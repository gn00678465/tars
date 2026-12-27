// The app's overlays (M4-P2, redrawn in M5) and how a scene opens each: csp.ts checks their keys,
// focus and backdrop, pull.ts that none lets a pull reload the page. The buttons are the M5
// design's, named in scenes.ts where the scenes use them too.
import {
  CONTEXT_BUTTON,
  DRAWER,
  MCP_ROW,
  SETTINGS_ENTRY,
  MODE_BUTTON,
  MODEL_BUTTON,
  SCENES,
  convIn,
} from "./scenes.ts";

export const WIDTHS = {
  desktop: { viewport: { width: 1280, height: 800 } },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

/** A scene's number by its name's start. */
export const sceneOf = (name: string) => {
  const n = SCENES.findIndex((s) => s.name.startsWith(name)) + 1;
  if (n === 0) throw new Error(`no scene ${name} in scenes.ts`);
  return n;
};
export const drawer = DRAWER;
export const conv = convIn;
export interface Overlay {
  name: string;
  scene: number;
  /** Clicks before the button, at each width. */
  before: Record<keyof typeof WIDTHS, string[]>;
  button: Partial<Record<keyof typeof WIDTHS, string>>;
  /** The popup's data-slot at each width; left out, the overlay is not there at that width. */
  slot: Partial<Record<keyof typeof WIDTHS, string>>;
  /** A menu: Tab leaves it and closes it, as the WAI-ARIA menu pattern has it. */
  menu?: boolean;
  /** On a phone, opened from another overlay, which closes: no button to give the focus back to. */
  from?: string;
  /** The width it fills the screen at: no page outside it to press. */
  fills?: keyof typeof WIDTHS;
}
/** The status and spending panel: the top bar's ⋯ opens it at both widths. */
export const STATUS_PHONE = '[aria-label="開啟系統狀態面板"]';
const STATUS = STATUS_PHONE;
const camp = "秋季露營裝備清單";
const roast = "咖啡烘焙紀錄整理";
export const OVERLAYS: Overlay[] = [
  {
    name: "status sheet",
    scene: sceneOf("mobile-01-done"),
    before: { desktop: [], phone: [] },
    button: { desktop: STATUS, phone: STATUS },
    slot: { desktop: "dialog-content", phone: "drawer-popup" },
  },
  {
    name: "context sheet",
    scene: sceneOf("mobile-09-context"),
    before: { desktop: [conv(camp)], phone: [drawer, conv(camp)] },
    button: { desktop: CONTEXT_BUTTON, phone: CONTEXT_BUTTON },
    slot: { desktop: "popover-content", phone: "drawer-popup" },
  },
  {
    name: "model menu and sheet",
    scene: sceneOf("mobile-06-slash"),
    before: { desktop: [], phone: [] },
    button: { desktop: MODEL_BUTTON, phone: MODEL_BUTTON },
    slot: { desktop: "popover-content", phone: "drawer-popup" },
  },
  {
    name: "approval mode menu and sheet",
    scene: sceneOf("mobile-07-mode"),
    before: { desktop: [conv(camp)], phone: [drawer, conv(camp)] },
    button: { desktop: MODE_BUTTON, phone: MODE_BUTTON },
    slot: { desktop: "popover-content", phone: "drawer-popup" },
  },
  {
    name: "fork from a reply",
    scene: sceneOf("mobile-01-done"),
    before: { desktop: [conv(roast)], phone: [drawer, conv(roast)] },
    button: { desktop: '[aria-label="從此處分叉"]', phone: '[aria-label="從此處分叉"]' },
    slot: { desktop: "popover-content", phone: "drawer-popup" },
  },
  {
    name: "side panel drawer",
    scene: sceneOf("mobile-10-sidebar"),
    before: { desktop: [], phone: [] },
    button: { phone: drawer },
    slot: { phone: "sheet-content" },
  },
  {
    name: "wiki source",
    scene: sceneOf("mobile-01-done"),
    before: {
      desktop: ['button:has-text("Knowledge")'],
      phone: [drawer, 'button:has-text("Knowledge")'],
    },
    button: { desktop: ".wiki-cite-pill", phone: ".wiki-cite-pill" },
    slot: { desktop: "dialog-content", phone: "drawer-popup" },
  },
  {
    name: "MCP server add",
    scene: sceneOf("mobile-14-mcp-settings"),
    before: {
      desktop: [SETTINGS_ENTRY, MCP_ROW],
      phone: [drawer, SETTINGS_ENTRY, MCP_ROW],
    },
    button: { desktop: 'button:has-text("新增伺服器")', phone: '[aria-label="新增伺服器"]' },
    slot: { desktop: "dialog-content", phone: "dialog-content" },
    fills: "phone",
  },
];
