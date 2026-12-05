import { dismissUpdate, installUpdate, useAppUpdate } from "../hooks/useAppUpdate";
import { IconButton } from "../design-system/IconButton";
import "./UpdateNotice.css";

/** Offers a newly released version once a check finds one; Settings has the same controls. */
export function UpdateNotice() {
  const update = useAppUpdate();
  if (update.status === "installing") {
    return <div className="updateNotice uiMenu" role="status" data-instant="">
      <span>Updating to AMBRA {update.version}{update.progress === null ? "…" : ` · ${Math.round(update.progress * 100)}%`}</span>
    </div>;
  }
  if (update.status !== "available" || update.dismissed) return null;
  return <div className="updateNotice uiMenu" data-instant="">
    <span role="status">AMBRA {update.version} is available</span>
    <button type="button" className="uiButton uiButtonPrimary updateNoticeInstall" onClick={() => void installUpdate()}>Update and restart</button>
    <IconButton label="Later" icon="/x.svg" data-tooltip="Later" onClick={dismissUpdate} />
  </div>;
}
