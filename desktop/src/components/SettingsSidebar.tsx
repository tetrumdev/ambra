import "./SettingsView.css";

export type SettingsTab = "general" | "appearance" | "lyrics" | "outputs" | "dsp" | "local" | "services" | "server" | "devices" | "configuration" | "keyboard" | "about";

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
    { id: "services", name: "Services" },
  ] },
  { label: "Server", tabs: [
    { id: "server", name: "Connection" },
    { id: "devices", name: "Devices" },
    { id: "configuration", name: "Configuration" },
  ] },
];

export function SettingsSidebar({ tab, onSelect, onClose }: {
  tab: SettingsTab;
  onSelect: (tab: SettingsTab) => void;
  onClose: () => void;
}) {
  return <aside className="settingsSidebar" aria-label="Settings navigation">
    <div className="settingsSidebarHeader">
      <h2 className="uiSectionLabel">Settings</h2>
      <button type="button" className="uiIconButton uiIconButtonQuiet" aria-label="Close settings" title="Close settings" onClick={onClose}>
        <img src="/x.svg" alt="" />
      </button>
    </div>
    {groups.map(group => <nav key={group.label} aria-label={group.label}>
      <h3 className="uiSectionLabel">{group.label}</h3>
      {group.tabs.map(item => <button type="button" key={item.id} id={`settings-tab-${item.id}`} className="sidebarBtn sidebarLibraryButton"
        aria-current={tab === item.id ? "page" : undefined} onClick={() => onSelect(item.id)}>{item.name}</button>)}
    </nav>)}
  </aside>;
}
