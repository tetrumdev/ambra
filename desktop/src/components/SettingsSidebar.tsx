import { useMemo, useRef } from "react";
import { useSidebarSearch } from "../hooks/useSidebarSearch";
import { revealSetting, searchSettings, type SettingsPage } from "../utils/settingsSearch";
import { MatchedText } from "./MatchedText";
import "./Sidebar.css";
import "./SettingsView.css";

export type SettingsTab = "general" | "appearance" | "lyrics" | "outputs" | "dsp" | "local" | "services" | "server" | "devices" | "configuration" | "keyboard" | "about";

const groups: Array<{ label: string; tabs: SettingsPage[] }> = [
  { label: "App", tabs: [
    { id: "general", name: "General" },
    { id: "appearance", name: "Appearance" },
    { id: "keyboard", name: "Keyboard" },
    { id: "about", name: "About" },
  ] },
  { label: "Playback", tabs: [
    { id: "lyrics", name: "Lyrics", later: ["Precise lyric timing"] },
    { id: "outputs", name: "Outputs" },
    { id: "dsp", name: "DSP", later: ["Headroom", "Parametric EQ", "Import AutoEq", "Equalizer", "Convolution", "Room correction"] },
  ] },
  { label: "Music sources", tabs: [
    { id: "local", name: "Local" },
    { id: "services", name: "Services", later: ["Accounts", "Sign in", "Manage services"] },
  ] },
  { label: "Server", tabs: [
    { id: "server", name: "Connection", later: ["Connection type", "Shared playback", "Connect by address", "Address or pairing link", "Pairing link file"] },
    { id: "devices", name: "Devices", later: ["Pair a device", "Pairing code", "Paired devices", "Invite a friend"] },
    { id: "configuration", name: "Configuration", later: [
      "Server name", "Listen address", "Local network discovery", "Remote networking", "Tailcat fallback", "pwnat fallback", "Public endpoint", "Diagnostics",
    ] },
  ] },
];
const pages = groups.flatMap(group => group.tabs);

export function SettingsSidebar({ tab, onSelect, onClose }: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  const root = useRef<HTMLElement>(null);
  const open = (page: SettingsPage) => {
    onSelect(page.id);
    if (query) revealSetting(page, query);
  };
  const { query, field, onKeyDown } = useSidebarSearch({
    root, placeholder: "Search settings", label: "Search all settings",
    openBest: () => { if (results[0]) open(results[0].page); },
  });
  const results = useMemo(() => searchSettings(pages, query), [query]);
  return <aside ref={root} className="settingsSidebar" aria-label="Settings navigation" onKeyDown={onKeyDown}>
    <div className="settingsSidebarHeader">
      <h2 className="uiSectionLabel">Settings</h2>
      <button type="button" className="uiIconButton uiIconButtonQuiet" aria-label="Close settings" title="Close settings" onClick={onClose}>
        <img src="/x.svg" alt="" />
      </button>
    </div>
    {field}
    {query ? <nav aria-label="Settings found">
      {results.map(({ page, context, others }) => <button type="button" key={page.id} id={`settings-tab-${page.id}`} className="sidebarBtn sidebarLibraryButton"
        aria-current={tab === page.id ? "page" : undefined} onClick={() => open(page)}>
        {page.name}
        {context && <span className="sidebarMatch"><MatchedText text={context} query={query} />{others > 0 && ` · ${others} more`}</span>}
      </button>)}
      {!results.length && <p className="sidebarSyncMessage uiMessage" role="status">No matching settings.</p>}
    </nav> : groups.map(group => <nav key={group.label} aria-label={group.label}>
      <h3 className="uiSectionLabel">{group.label}</h3>
      {group.tabs.map(item => <button type="button" key={item.id} id={`settings-tab-${item.id}`} className="sidebarBtn sidebarLibraryButton"
        aria-current={tab === item.id ? "page" : undefined} onClick={() => onSelect(item.id)}>{item.name}</button>)}
    </nav>)}
  </aside>;
}
