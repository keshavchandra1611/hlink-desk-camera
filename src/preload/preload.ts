// Bridge between the page and the main process: the page gets window.radio and nothing else.
import { contextBridge, ipcRenderer } from "electron";
import type { RadioApi, State } from "../shared/types";

const api: RadioApi = {
  photo: (w, kb, stay) => ipcRenderer.invoke("photo", w, kb, stay),
  ask: (from, to) => ipcRenderer.invoke("ask", from, to),
  getState: () => ipcRenderer.invoke("getState"),
  stop: () => ipcRenderer.invoke("stop"),
  reset: () => ipcRenderer.invoke("reset"),
  power: (on, from, to) => ipcRenderer.invoke("power", on, from, to),
  camWifi: (on, from, to) => ipcRenderer.invoke("camWifi", on, from, to),
  sendLogin: (name, password, macs) => ipcRenderer.invoke("sendLogin", name, password, macs),
  boardLogs: (mac, on) => ipcRenderer.invoke("boardLogs", mac, on),
  micStart: (ip, classroom) => ipcRenderer.invoke("micStart", ip, classroom),
  micStop: () => ipcRenderer.invoke("micStop"),
  onMic: listener => { ipcRenderer.on("mic", (_e, d: Uint8Array) => listener(d)); },
  onMicEnd: listener => { ipcRenderer.on("micEnd", (_e, why: string) => listener(why)); },
  onButton: listener => { ipcRenderer.on("button", (_e, b) => listener(b)); },
  onBoardLog: listener => { ipcRenderer.on("boardLog", (_e, mac: string, text: string) => listener(mac, text)); },
  light: (red, green, blue, from, to) => ipcRenderer.invoke("light", red, green, blue, from, to),
  lightAuto: (from, to) => ipcRenderer.invoke("lightAuto", from, to),
  setRange: (from, to) => ipcRenderer.send("range", from, to),
  onState: listener => { ipcRenderer.on("state", (_e, state: State) => listener(state)); },
};
contextBridge.exposeInMainWorld("radio", api);
