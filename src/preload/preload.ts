// Bridge between the page and the main process: the page gets window.radio and nothing else.
import { contextBridge, ipcRenderer } from "electron";
import type { RadioApi, State } from "../shared/types";

const api: RadioApi = {
  ask: (from, to) => ipcRenderer.invoke("ask", from, to),
  getState: () => ipcRenderer.invoke("getState"),
  stop: () => ipcRenderer.invoke("stop"),
  reset: () => ipcRenderer.invoke("reset"),
  power: (on, from, to) => ipcRenderer.invoke("power", on, from, to),
  light: (red, green, blue, from, to) => ipcRenderer.invoke("light", red, green, blue, from, to),
  lightAuto: (from, to) => ipcRenderer.invoke("lightAuto", from, to),
  setRange: (from, to) => ipcRenderer.send("range", from, to),
  onState: listener => { ipcRenderer.on("state", (_e, state: State) => listener(state)); },
};
contextBridge.exposeInMainWorld("radio", api);
