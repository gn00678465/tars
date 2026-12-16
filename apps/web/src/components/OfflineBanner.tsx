import { hhmm } from "./time.ts";
import "./shell.css";

/** Under the top bar while the local end cannot be reached (mobile-12): when, and a retry now. */
export function OfflineBanner(props: {
  /** When the connection dropped, on the wall clock. */
  since: number;
  /** The local end's time zone from status; the browser's own when absent. */
  timeZone?: string;
  /** Reconnects now, not at the next backoff step. */
  onReconnect: () => void;
}) {
  return (
    <div className="offline-banner" role="alert">
      <span>無法連線至本機端的 tars 服務（{hhmm(props.since, props.timeZone)} 中斷）</span>
      <button className="btn slim" type="button" onClick={props.onReconnect}>
        重新連線
      </button>
    </div>
  );
}
