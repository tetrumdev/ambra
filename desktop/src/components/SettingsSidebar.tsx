import { useLayoutEffect, useRef, useState } from "react";
import { DropdownChevron } from "../design-system/DropdownChevron";
import { useClientConnection } from "../hooks/ClientConnectionContext";
import { setDetailsOpen } from "../utils/detailsMotion";
import type { ServerTab } from "../utils/preferences";
import "./SettingsView.css";
export type SettingsTab = "general" | "appearance" | "lyrics" | "outputs" | "dsp" | "server" | "local" | "keyboard" | "about";

const groups: Array<{ label: string; tabs: { id: SettingsTab; name: string }[] }> = [
  { label: "App", tabs: [
    { id: "general", name: "General" },
    { id: "appearance", name: "Appearance" },
    { id: "keyboard", name: "Keyboard" },
    { id: "about", name: "About" },
  ] },
  { label: "Playback", tabs: [
    { id: "lyrics", name: "Lyrics" },
    { id: "outputs", name: "Outputs" },
    { id: "dsp", name: "DSP" },
  ] },
  { label: "Music sources", tabs: [
    { id: "local", name: "Local" },
    { id: "server", name: "Server" },
  ] },
];

export function SettingsSidebar({ tab, onSelect, serverTab, onSelectServerTab, onClose }: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  serverTab: ServerTab;
  onSelectServerTab: (tab: ServerTab) => void;
  onClose: () => void;
}) {
  const { connected } = useClientConnection();
  const serverGroup = useRef<HTMLDetailsElement>(null);
  const [serverCollapsed, setServerCollapsed] = useState(false);
  const serverActive = tab === "server";
  const serverExpanded = serverActive && !serverCollapsed;
  const visibleServerTab = connected ? serverTab : "connection";

  useLayoutEffect(() => {
    if (serverGroup.current) setDetailsOpen(serverGroup.current, serverExpanded);
  }, [serverExpanded]);

  return <aside className="settingsSidebar" aria-label="Settings navigation">
    <div className="settingsSidebarHeader">
      <h2 className="uiSectionLabel">Settings</h2>
      <button type="button" className="uiIconButton uiIconButtonQuiet" aria-label="Close settings" title="Close settings" onClick={onClose}>
        <img src="/x.svg" alt="" />
      </button>
    </div>
    {groups.map(group => <nav key={group.label} aria-label={group.label}>
      <h3 className="uiSectionLabel">{group.label}</h3>
      {group.tabs.map(item => item.id === "server" ?
      <details ref={serverGroup} className="settingsServerNavigation playlistDropdown" key={item.id}>
        <summary id="settings-tab-server" className="sidebarBtn sidebarLibraryButton settingsServerToggle"
          aria-current={serverActive && !serverExpanded ? "page" : undefined}
          aria-expanded={serverExpanded} aria-controls="settings-server-pages" onClickCapture={event => {
            event.preventDefault();
            if (serverGroup.current) setDetailsOpen(serverGroup.current, !serverExpanded, event.detail);
            if (serverActive) setServerCollapsed(serverExpanded);
            else { setServerCollapsed(false); onSelect("server"); }
          }}>Server<DropdownChevron /></summary>
        <div className="sidebarLibrarySections" id="settings-server-pages" inert={!serverExpanded}>
          <button type="button" className="sidebarBtn sidebarLibraryButton" aria-controls="settings-server-panel-connection"
            aria-current={visibleServerTab === "connection" ? "page" : undefined} onClick={() => onSelectServerTab("connection")}>Connection</button>
          {connected && <button type="button" className="sidebarBtn sidebarLibraryButton" aria-controls="settings-server-panel-settings"
            aria-current={visibleServerTab === "settings" ? "page" : undefined} onClick={() => onSelectServerTab("settings")}>Settings</button>}
        </div>
      </details> : <button type="button" key={item.id} id={`settings-tab-${item.id}`} className="sidebarBtn sidebarLibraryButton"
        aria-current={tab === item.id ? "page" : undefined} onClick={event => {
          if (serverGroup.current) setDetailsOpen(serverGroup.current, false, event.detail);
          onSelect(item.id);
        }}>{item.name}</button>)}
    </nav>)}
  </aside>;
}
