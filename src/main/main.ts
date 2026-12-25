// Electron main process: owns the serial link, opens the window, answers the page over IPC.
import { app, BrowserWindow, ipcMain } from "electron";
import * as path from "node:path";
import * as http from "node:http";
import { Link } from "./link";

const root = path.join(__dirname, "..", "..");                       // the dashboard folder
const portArg = process.argv.find(a => a.startsWith("--port="))?.slice(7) || process.env.RECEIVER_PORT;

let win: BrowserWindow | null = null;
let link: Link;
let desks: [number, number] = [1, 1];                               // "Desks from ... to" on the page, kept up to date by the page
let leaving = false;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 760, minHeight: 560, title: "Desk cameras over Wi-Fi",
    webPreferences: { preload: path.join(__dirname, "..", "preload", "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  void win.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  win.on("closed", () => { win = null; });
}

app.whenReady().then(() => {
  link = new Link(path.join(root, "pictures"), portArg);
  let pending = false;
  link.on("state", () => {                                           // at most one update per 100 ms
    if (pending) return;
    pending = true;
    setTimeout(() => { pending = false; win?.webContents.send("state", link.state()); }, 100);
  });
  ipcMain.handle("photo", (_e, w: number, kb: number, stay: number) => { link.photo = { w: Math.max(0, Number(w) | 0), kb: Math.max(0, Number(kb) | 0), stay: Math.max(0, Math.min(120, Number(stay) || 0)) }; return {}; });
  ipcMain.handle("ask", (_e, from: number, to: number) => link.ask(Number(from), Number(to)));
  ipcMain.handle("power", (_e, on: boolean, from: number, to: number) => link.power(!!on, Number(from), Number(to)));
  ipcMain.handle("camWifi", (_e, on: boolean, from: number, to: number) => link.camWifi(!!on, Number(from), Number(to)));
  ipcMain.handle("sendLogin", (_e, name: string, password: string, macs: string[]) => link.sendLogin(String(name), String(password), Array.isArray(macs) ? macs.map(String) : []));
  // Live microphone of one camera: the sound is read here as it arrives and passed straight to the page, which plays
  // it at once. (A plain <audio> element keeps seconds of sound in its buffer before playing, hence a long delay.)
  let mic: http.ClientRequest | null = null;
  const micStop = () => { mic?.destroy(); mic = null; };
  ipcMain.handle("micStart", (_e, ip: string, classroom: string) => {
    micStop();
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(String(ip))) return { error: "No camera address." };
    const req = http.get({ host: ip, port: 8081, path: `/audio?classroomId=${encodeURIComponent(String(classroom))}`, timeout: 6000 }, res => {
      if (res.statusCode !== 200) { win?.webContents.send("micEnd", `the camera answered ${res.statusCode}`); res.resume(); if (mic === req) mic = null; return; }
      res.socket.setNoDelay(true);
      res.on("data", (d: Buffer) => { if (mic === req) win?.webContents.send("mic", d); });
      res.on("end", () => { if (mic === req) { mic = null; win?.webContents.send("micEnd", "the camera ended the sound"); } });
    });
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.on("error", e => { if (mic === req) { mic = null; win?.webContents.send("micEnd", `the camera could not be reached (${e.message})`); } });
    mic = req;
    return {};
  });
  ipcMain.handle("micStop", () => { micStop(); return {}; });
  ipcMain.handle("boardLogs", (_e, mac: string, on: boolean) => link.boardLogs(String(mac), !!on));
  link.on("button", (b: unknown) => win?.webContents.send("button", b));
  link.on("boardLog", (mac: string, text: string) => win?.webContents.send("boardLog", mac, text));
  ipcMain.handle("lightAuto", (_e, from: number, to: number) => link.lightAuto(Number(from), Number(to)));
  ipcMain.handle("light", (_e, r: number, g: number, b: number, from: number, to: number) => link.light(Number(r), Number(g), Number(b), Number(from), Number(to)));
  ipcMain.on("range", (_e, from: number, to: number) => { desks = [Number(from) || 1, Number(to) || Number(from) || 1]; });
  ipcMain.handle("getState", () => link.state());
  ipcMain.handle("stop", () => link.stop());
  ipcMain.handle("reset", () => link.reset());
  createWindow();
  app.on("activate", () => { if (!win) createWindow(); });
});

app.on("window-all-closed", () => app.quit());

// Closing the dashboard switches the camera supply off on the desks chosen on the page. The receiver board
// broadcasts the request for 1.5 s by itself, so the app waits 2 s before it lets go of the serial port.
app.on("before-quit", e => {
  if (leaving || !link) return;
  leaving = true;
  const r = link.power(false, desks[0], desks[1]);
  console.log(r.error ? `closing: camera supply not switched off (${r.error})` : `closing: camera supply off asked for desks ${desks[0]} to ${desks[1]}`);
  if (r.error) return;                                               // no receiver: nothing to send, quit at once
  e.preventDefault();
  setTimeout(() => app.quit(), 2000);
});
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => app.quit());   // Ctrl+C in the terminal goes the same way
