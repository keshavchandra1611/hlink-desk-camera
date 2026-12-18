# Camera radio link dashboard

Electron app (TypeScript). Asks desk cameras for pictures over the radio link (no access point) and shows them as they arrive.

```
npm install        # once
npm start          # build and open the window
npm test           # protocol tests
```

- `src/main/` main process: `main.ts` (window, IPC), `link.ts` (serial link to the PC-side receiver ESP32, picture rebuild), `protocol.ts` (packet and frame formats)
- `src/preload/preload.ts` exposes `window.radio` to the page
- `src/renderer/` the page: `index.html`, `styles.css`, `renderer.ts`
- `src/shared/types.ts` types used by both sides
- `pictures/` received pictures (not committed)

The receiver is found by its CP2102 USB chip. To choose a port yourself: `npx electron . --port=/dev/cu.usbserial-0001`.
Only one program can use the receiver's serial port at a time, so close any serial monitor on it first.

How a picture travels: this app -> serial -> PC-side ESP32 -> Bluetooth LE broadcast -> desk ESP32 -> pin 5 wire -> camera ->
ad-hoc 802.11 broadcast -> PC-side ESP32 -> serial -> this app. Firmware: `camhi-debug/esp32/raw_receiver`,
`camhi-debug/esp32/camera_link`, camera side `camhi-debug/rawlink`.
