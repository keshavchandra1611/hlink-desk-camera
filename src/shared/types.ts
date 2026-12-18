// Shared between the main process and the renderer (types only).

export type ShotStatus = "asked" | "receiving" | "done" | "incomplete" | "no answer" | "damaged" | "stopped";

export interface Shot {
  run: number;            // request number
  from: number;           // desks asked, first and last
  to: number;
  asked: number;          // ms since 1970
  status: ShotStatus;
  desk?: number;          // desk that answered
  bytes?: number;         // picture size
  got?: number;           // frames received
  total?: number;         // frames in the picture
  copies?: number;        // frames heard, counting repeats
  firstMs?: number;       // ask to first frame
  doneMs?: number;        // ask to complete picture
  airMs?: number;         // first to last frame, measured on the receiver
  rssi?: number;          // dBm
  dropped?: number;       // frames the receiver had no room for
  retries?: number;       // times the missing frames were asked for again
  file?: string;          // absolute path of the saved picture
}

export interface Receiver {
  connected: boolean;     // serial port open
  ready: boolean;         // the board has answered
  alive: boolean;         // heard from it in the last few seconds
  port?: string;
  mac?: string;
  chip?: string;
  channel?: number;
  network: boolean;       // the cameras' ad-hoc network has been seen
  heard: number;          // 802.11 frames of any kind
  cameraFrames: number;   // valid frames from cameras
  badPackets: number;     // serial packets from the receiver that arrived damaged
  error?: string;
}

export interface LogLine { time: string; text: string; }

export interface State {
  receiver: Receiver;
  shots: Shot[];
  log: LogLine[];
}

export interface AskResult { run?: number; error?: string; }

/** What the preload script exposes to the page as window.radio. */
export interface RadioApi {
  ask(from: number, to: number): Promise<AskResult>;
  getState(): Promise<State>;
  /** Give up on every request still waiting. */
  stop(): Promise<void>;
  /** Stop, clear the list and the log, and restart the receiver board. Saved picture files stay. */
  reset(): Promise<void>;
  onState(listener: (state: State) => void): void;
}
