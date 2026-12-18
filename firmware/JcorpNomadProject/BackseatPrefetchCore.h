// BackseatPrefetchCore.h - the ring behind BackseatPrefetch.h, with nothing board-specific
// in it so it can be tested on a desktop (firmware/tests/prefetch_test.cpp).
//
// One ring belongs to one HTTP media response. Two parties touch it:
//   the consumer  the response's fill callback (network task). It only ever moves forward
//                 through the file, and tells the ring where it is after every fill.
//   the producer  the prefetch task. It reads the card ahead of the consumer, straight
//                 into the ring, in whole sectors.
//
// File offsets, not indexes, are the state: bytes [head, tail) of the file are in the
// ring, and offset X lives at buf[(X - base) % size]. base and tail are always multiples
// of 512 and size is a multiple of the read chunk, so every card read lands on a
// 512-byte (and so 64-byte) boundary of the buffer and never has to wrap. base is rounded
// down to a whole chunk of the file, so reads line up with the card's clusters where the
// clusters are at least a chunk (SdFat splits a read at every cluster boundary).
//
// The lock only guards the three offsets. Data is copied with it released: the producer
// writes only beyond tail and below head + size, the consumer reads only [head, tail), and
// each publishes its own offset afterwards. The ring is only emptied and re-based by the
// producer, between its reads, when head >= tail (which cannot be true while the consumer
// is copying) or after rebind() moved the consumer somewhere the ring doesn't hold.

#ifndef BACKSEAT_PREFETCH_CORE_H
#define BACKSEAT_PREFETCH_CORE_H

#include <stddef.h>
#include <stdint.h>
#include <string.h>

template <class Lock>
class BsPfRing {
 public:
  // buf: size bytes, 64-byte aligned. size: a multiple of chunk. chunk: a multiple of 512.
  // limit: one past the last file byte worth reading (end of the range, or of the file).
  void init(uint8_t *buf, size_t size, size_t chunk, size_t minTarget, uint64_t start, uint64_t limit) {
    _buf = buf; _size = size; _chunk = chunk; _minTarget = minTarget; _limit = limit;
    _head = start; _base = _tail = start & ~(uint64_t)(_chunk - 1);
    _consumed = 0; _reading = false; _eof = false; _stale = false;
  }
  bool ready() const { return _buf != nullptr; }
  uint8_t *buffer() const { return _buf; }

  // Consumer: copy up to want bytes at file offset pos. 0 = not in the ring (a miss).
  size_t take(uint64_t pos, uint8_t *out, size_t want) {
    Lock::enter();
    _head = pos;
    const uint64_t t = _tail, b = _base;
    const bool stale = _stale;
    Lock::exit();
    if (stale || pos < b || pos >= t) return 0;
    size_t n = (t - pos) < (uint64_t)want ? (size_t)(t - pos) : want;
    const size_t idx = (size_t)((pos - b) % _size);
    const size_t first = (_size - idx) < n ? (_size - idx) : n;
    memcpy(out, _buf + idx, first);
    if (n > first) memcpy(out + first, _buf, n - first);
    Lock::enter();
    _head = pos + n;
    _consumed += n;
    Lock::exit();
    return n;
  }

  // Consumer: it got bytes some other way (the direct card read) and is now at pos.
  void advance(uint64_t pos, size_t got) {
    Lock::enter();
    _head = pos;
    _consumed += got;
    Lock::exit();
  }

  // Consumer: a new reply takes this ring over (the last one ended; same file) and will
  // read from pos up to limit. If pos is where the ring already is, it carries on and what
  // is buffered is kept. Anywhere else (a seek) nothing in the ring can be trusted, bytes
  // below the old position may have been overwritten, so it is marked stale and the
  // producer starts it again at pos before its next read.
  void rebind(uint64_t pos, uint64_t limit) {
    Lock::enter();
    if (pos < _head || pos > _tail) _stale = true;
    _head = pos;
    _limit = limit;
    Lock::exit();
  }

  // Either side: bytes buffered ahead of the consumer, and what the producer aims for.
  // The aim grows with what the response has actually used, so a player's short probing
  // requests never trigger big reads, and a film that keeps playing gets the whole ring.
  size_t buffered() {
    Lock::enter();
    const size_t n = (!_stale && _tail > _head) ? (size_t)(_tail - _head) : 0;
    Lock::exit();
    return n;
  }
  size_t target() {
    Lock::enter();
    const uint64_t c = _consumed;
    Lock::exit();
    return targetFor(c);
  }
  bool producerBusy() {
    Lock::enter();
    const bool r = _reading;
    Lock::exit();
    return r;
  }

  // Producer, step 1: where and how much to read next. Returns 0 when there is nothing to
  // do. Otherwise *off is the file offset and *dst the place in the ring, and the caller
  // must follow with produced().
  size_t plan(uint64_t *off, uint8_t **dst) {
    Lock::enter();
    if (_stale || _head < _base) {          // the consumer moved away: start again where it is
      _base = _tail = _head & ~(uint64_t)(_chunk - 1);
      _stale = false;
      _eof = false;
    }
    if (_eof) { Lock::exit(); return 0; }
    if (_head >= _tail) _base = _tail = _head & ~(uint64_t)(_chunk - 1);   // empty: start again here
    const uint64_t h = _head, t = _tail;
    const size_t ahead = t > h ? (size_t)(t - h) : 0;   // tail was rounded down, it can sit just below head
    const uint64_t hs = h & ~(uint64_t)511;              // first sector still wanted
    const size_t held = t > hs ? (size_t)(t - hs) : 0;
    size_t n = 0;
    if (t < _limit && ahead < targetFor(_consumed) && _size - held >= _chunk) {
      // up to the next chunk boundary of the file: a whole chunk, except straight after a
      // read that stopped short at the end of an earlier reply's range
      n = _chunk - (size_t)(t & (uint64_t)(_chunk - 1));
      const uint64_t left = ((_limit - t) + 511) & ~(uint64_t)511;   // whole sectors to the end
      if (left < n) n = (size_t)left;
      *off = t;
      *dst = _buf + (size_t)((t - _base) % _size);
    }
    Lock::exit();
    return n;
  }

  // Producer, step 2: got bytes arrived (asked for n). A short read is the end of the file.
  void produced(size_t n, size_t got) {
    Lock::enter();
    _tail += got;
    if (got < n) _eof = true;
    _reading = false;
    Lock::exit();
  }

  // Producer: the planned read is now really under way (it has the card). Only so the
  // consumer can tell "wait a moment, your bytes are coming" from "nothing is happening".
  void reading() {
    Lock::enter();
    _reading = true;
    Lock::exit();
  }

  // Producer: the read planned didn't happen (card busy). Nothing changes, plan() again later.
  void cancel() {
    Lock::enter();
    _reading = false;
    Lock::exit();
  }

  size_t targetFor(uint64_t consumed) const {
    const size_t cap = _size - _chunk;          // plan() needs one chunk of room
    size_t t = consumed > cap ? cap : (size_t)consumed;
    if (t < _minTarget) t = _minTarget;
    return t > cap ? cap : t;
  }

 private:
  uint8_t *_buf = nullptr;
  size_t _size = 0, _chunk = 0, _minTarget = 0;
  uint64_t _limit = 0;
  uint64_t _base = 0, _head = 0, _tail = 0, _consumed = 0;
  bool _reading = false, _eof = false, _stale = false;
};

#endif  // BACKSEAT_PREFETCH_CORE_H
