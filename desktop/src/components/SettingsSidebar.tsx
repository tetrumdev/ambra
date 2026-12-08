import { useState } from "react";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import type { ServerTab } from "../utils/preferences";
import "./SettingsView.css";
export type SettingsTab = "general" | "appearance" | "lyrics" | "outputs" | "dsp" | "server" | "local" | "keyboard" | "about";

const tabs: Array<{ id: SettingsTab; name: string }> = [
  { id: "general", name: "General" },
  { id: "appearance", name: "Appearance" },
  { id: "lyrics", name: "Lyrics" },
  { id: "outputs", name: "Outputs" },
  { id: "dsp", name: "DSP" },
  { id: "server", name: "Server" },
  { id: "local", name: "Local" },
  { id: "keyboard", name: "Keyboard" },
  { id: "about", name: "About" },
];

export function SettingsSidebar({ tab, onSelect, serverTab, onSelectServerTab, onClose }: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  serverTab: ServerTab;
  onSelectServerTab: (tab: ServerTab) => void;
  onClose: () => void;
}) {
  const { connected } = useClientConnection();
  const [serverCollapsed, setServerCollapsed] = useState(false);
  const serverActive = tab === "server";
  const serverExpanded = serverActive && !serverCollapsed;
  const visibleServerTab = connected ? serverTab : "connection";

  return <aside className="settingsSidebar" aria-label="Settings navigation">
    <div className="settingsSidebarHeader">
      <h2 className="uiSectionLabel">Settings</h2>
      <button type="button" className="uiIconButton uiIconButtonQuiet" aria-label="Close settings" title="Close settings" onClick={onClose}>
        <img src="/x.svg" alt="" />
      </button>
    </div>
    <nav>{tabs.map(item => item.id === "server" ?
      <div className="settingsServerNavigation" key={item.id}>
        <button type="button" id="settings-tab-server" className="sidebarBtn sidebarLibraryButton settingsServerToggle"
          aria-current={serverActive && !serverExpanded ? "page" : undefined}
          aria-expanded={serverExpanded} aria-controls="settings-server-pages" onClick={() => {
            if (serverActive) setServerCollapsed(serverExpanded);
            else { setServerCollapsed(false); onSelect("server"); }
          }}>Server<DropdownChevron /></button>
        <div className="sidebarLibrarySections" id="settings-server-pages" hidden={!serverExpanded}>
          <button type="button" className="sidebarBtn sidebarLibraryButton" aria-controls="settings-server-panel-connection"
            aria-current={visibleServerTab === "connection" ? "page" : undefined} onClick={() => onSelectServerTab("connection")}>Connection</button>
          {connected && <button type="button" className="sidebarBtn sidebarLibraryButton" aria-controls="settings-server-panel-settings"
            aria-current={visibleServerTab === "settings" ? "page" : undefined} onClick={() => onSelectServerTab("settings")}>Settings</button>}
        </div>
      </div> : <button type="button" key={item.id} id={`settings-tab-${item.id}`} className="sidebarBtn sidebarLibraryButton"
        aria-current={tab === item.id ? "page" : undefined} onClick={() => onSelect(item.id)}>{item.name}</button>)}</nav>
  </aside>;
}
