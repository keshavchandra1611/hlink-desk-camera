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
  listener: boolean;      // the camera's link program is running (it has booted)
  ip?: string;            // the camera's Wi-Fi address, when it has joined
  className: string;      // class with section, set when the board was flashed; also the camera's classroom ID
  login: boolean;         // a Wi-Fi login is stored in the board
  loginSent?: "sending" | "stored" | "not confirmed";   // the login sent from this dashboard: on its way, confirmed by the board's report, or not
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
  askedWifi?: string;     // last Wi-Fi radio request sent, in words
  askedLogin?: string;    // last Wi-Fi login sent to desk boards, in words (never the password)
  features?: string[];    // what the main process can do; the page checks this to notice an app that was not restarted
}

export interface AskResult { run?: number; error?: string; }

/** What the preload script exposes to the page as window.radio. */
export interface RadioApi {
  /** Size (width in pixels, 0 = full) and largest file (KB, 0 = no limit) for the pictures asked from now on. */
  /** stay: seconds the camera stays awake after each picture (a repeating request sets it past its interval; 0 = sleep at once). */
  photo(w: number, kb: number, stay: number): Promise<AskResult>;
  ask(from: number, to: number): Promise<AskResult>;
  getState(): Promise<State>;
  /** Give up on every request still waiting. */
  stop(): Promise<void>;
  /** Stop, clear the list and the log, and restart the receiver board. Saved picture files stay. */
  reset(): Promise<void>;
  /** Ask the desk boards from..to to switch the camera supply. One way: the next battery report shows the result. */
  power(on: boolean, from: number, to: number): Promise<AskResult>;
  /** Ask the desk boards from..to to tell their camera "wifi on" / "wifi off" (radio module powered / unpowered). */
  camWifi(on: boolean, from: number, to: number): Promise<AskResult>;
  /** Send a Wi-Fi login to the desk boards with these addresses. They store it and give it to their camera when it asks. */
  sendLogin(name: string, password: string, macs: string[]): Promise<AskResult>;
  /** Start or stop the live log of one desk board (it comes in over Bluetooth, slowly, and can have gaps). */
  boardLogs(mac: string, on: boolean): Promise<AskResult>;
  onBoardLog(listener: (mac: string, text: string) => void): void;
  /** The reset button on a desk camera: state 1 pressed, 2 let go before 3 s, 3 held (reset done). */
  /** Live microphone of one camera (16 kHz, 16-bit, mono, with a 44-byte WAV header first); one at a time. */
  micStart(ip: string, classroom: string): Promise<AskResult>;
  micStop(): Promise<AskResult>;
  onMic(listener: (data: Uint8Array) => void): void;
  onMicEnd(listener: (why: string) => void): void;
  onButton(listener: (b: { mac: string; desk: number; className: string; state: number }) => void): void;
  /** Ask the desk boards from..to to set their RGB light, each colour 0..255 (0 0 0 = off). */
  light(red: number, green: number, blue: number, from: number, to: number): Promise<AskResult>;
  /** Ask the desk boards from..to to show the camera's status on their light again (red, blinking orange, green). */
  lightAuto(from: number, to: number): Promise<AskResult>;
  /** Tell the app which desks are chosen, so it can switch their camera supply off when it is closed. */
  setRange(from: number, to: number): void;
  onState(listener: (state: State) => void): void;
}
