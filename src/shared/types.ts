// Shared between the main process and the renderer (types only).

export type ShotStatus = "asked" | "receiving" | "done" | "incomplete" | "no answer" | "damaged" | "stopped";

/** Step times measured on the camera, in ms since its request script started. */
export interface CamTimes {
  bus?: number;           // Wi-Fi module powered and seen on USB (missing: the radio was already on)
  drv?: number;           // driver loaded
  net?: number;           // ad-hoc network joined
  seen?: number;          // receiver seen, ready to send
  pic?: number;           // picture ready in the camera (runs alongside the radio start)
  tx?: number;            // sending starts
}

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
  cam?: CamTimes;         // step times the camera added after the picture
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

/** What a desk board last reported about itself over Bluetooth (battery, camera supply). */
export interface DeskReport {
  desk: number;
  millivolts: number;     // battery voltage at rest (the drop under the camera's load is added back)
  loadedMillivolts?: number;   // what the board measures while the camera supply is on
  power: boolean;         // camera supply switched on
  listener: boolean;      // the camera's request listener is running
  rssi: number;           // dBm at the receiver
  mac: string;            // the desk board's Bluetooth address
  at: number;             // ms since 1970
}

export interface LogLine { time: string; text: string; }

export interface State {
  receiver: Receiver;
  shots: Shot[];
  log: LogLine[];
  desks: DeskReport[];    // one per desk board heard, lowest desk first
  askedPower?: string;    // last camera-supply request sent, in words
  askedLight?: string;    // last light request sent, in words
  features?: string[];    // what the main process can do; the page checks this to notice an app that was not restarted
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
  /** Ask the desk boards from..to to switch the camera supply. One way: the next battery report shows the result. */
  power(on: boolean, from: number, to: number): Promise<AskResult>;
  /** Ask the desk boards from..to to set their RGB light, each colour 0..255 (0 0 0 = off). */
  light(red: number, green: number, blue: number, from: number, to: number): Promise<AskResult>;
  /** Ask the desk boards from..to to show the camera's status on their light again (red, blinking orange, green). */
  lightAuto(from: number, to: number): Promise<AskResult>;
  /** Tell the app which desks are chosen, so it can switch their camera supply off when it is closed. */
  setRange(from: number, to: number): void;
  onState(listener: (state: State) => void): void;
}
