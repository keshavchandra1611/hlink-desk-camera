// Feature flags: switches for things that are meant to be temporary. Set one to false to turn it off;
// to remove a feature for good, delete its flag and the code that reads it.

/** Show the time the picture was asked for (button press) in the right corner of the big picture. */
export const STAMP_PICTURES = true;

/** Wi-Fi version: pictures are fetched from the camera's own web server. Every request must carry the camera's
 *  classroom ID (the desk board gives it to the camera together with the Wi-Fi login). */
export const CLASSROOM_ID = "CLASSROOM-101";
export const CAMERA_PORT = 8081;

/** Battery voltage shown as a percentage: a straight line between these two, cut off at 0 and 100.
 *  Assumed, not measured: a single 3.3 V (LiFePO4-type) cell. Change both when the cell's real curve is known. */
export const BATTERY_EMPTY_MV = 3000;
export const BATTERY_FULL_MV = 3400;

/** Correction for the desk board's voltage reading (its reference and the two divider resistors are a little off).
 *  Measured once on desk 1, 2026-12-21: the board said 3.38 V while a multimeter on the battery said 3.33 V.
 *  One number for every board for now; it belongs in each board once there are many. */
export const BATTERY_CORRECTION = 3330 / 3380;
