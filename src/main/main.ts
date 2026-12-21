// Electron main process: owns the serial link, opens the window, answers the page over IPC.
import { app, BrowserWindow, ipcMain } from "electron";
import * as path from "node:path";
import { Link } from "./link";

const root = path.join(__dirname, "..", "..");                       // the dashboard folder
const portArg = process.argv.find(a => a.startsWith("--port="))?.slice(7) || process.env.RECEIVER_PORT;

let win: BrowserWindow | null = null;
let link: Link;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 760, minHeight: 560, title: "Camera radio link",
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
  ipcMain.handle("ask", (_e, from: number, to: number) => link.ask(Number(from), Number(to)));
  ipcMain.handle("power", (_e, on: boolean, from: number, to: number) => link.power(!!on, Number(from), Number(to)));
  ipcMain.handle("light", (_e, r: number, g: number, b: number, from: number, to: number) => link.light(Number(r), Number(g), Number(b), Number(from), Number(to)));
  ipcMain.handle("getState", () => link.state());
  ipcMain.handle("stop", () => link.stop());
  ipcMain.handle("reset", () => link.reset());
  createWindow();
  app.on("activate", () => { if (!win) createWindow(); });
});

app.on("window-all-closed", () => app.quit());
