// NomadHeadless.h: Backseat's headless build (NOMAD_FEAT_HEADLESS, backseat_config.h).
//
// Upstream runs LVGL on the screenless P4 boards "into a sink" so every lv_*/ui_* call in
// the sketch works unchanged. That costs a 48 KB LVGL heap and two draw buffers in
// internal RAM, a 5 ms esp_timer tick and a 100 Hz pump task, all for pixels nobody sees.
//
// With NOMAD_USE_LVGL 0 the sketch's display calls below become no-ops, so nothing is
// initialised, nothing runs, and the linker drops LVGL, the ui_* screens and the draw
// buffers. Include it after ui.h / LVGL_Driver.h / Display_ST7789.h: the macros replace
// only calls that come after it, the library's own declarations stay as they are.
// Boot and status messages still go to serial and the web log, as before.
//
// A board with a screen (NOMAD_HAS_DISPLAY 1) or BACKSEAT=0 leaves all of this out.

#ifndef NOMAD_HEADLESS_H
#define NOMAD_HEADLESS_H

#include "nomad_board.h"

#if !NOMAD_USE_LVGL
  // Panel and LVGL bring-up (Display_ST7789 / LVGL_Driver / SquareLine ui.c)
  #define LCD_Init()                 ((void)0)
  #define Lvgl_Init()                ((void)0)
  #define ui_init()                  ((void)0)
  #define Timer_Loop()               ((void)0)
  #define LCD_SetRotation180(flip)   ((void)0)
  #define Set_Backlight(level)       ((void)0)
  // The lv_* calls the sketch makes. Arguments are not evaluated.
  #define lv_timer_handler()                 (0u)
  #define lv_scr_load(scr)                   ((void)0)
  #define lv_scr_act()                       ((lv_obj_t *)NULL)
  #define lv_obj_invalidate(obj)             ((void)0)
  #define lv_obj_clear_flag(obj, f)          ((void)0)
  #define lv_obj_add_flag(obj, f)            ((void)0)
  #define lv_obj_add_state(obj, s)           ((void)0)
  #define lv_obj_clear_state(obj, s)         ((void)0)
  #define lv_textarea_set_text(obj, txt)     ((void)0)
  #define lv_label_set_text(obj, txt)        ((void)0)
  #define lv_bar_set_value(obj, v, anim)     ((void)0)
#endif

#endif  // NOMAD_HEADLESS_H
