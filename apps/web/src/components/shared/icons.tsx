import React from 'react';
import { Ban, Globe, Brain, Crop, Dices, FileText, Film, Flame, Grip, Images, Repeat, Send, Settings, Sparkles, Star, Volume2, VolumeX, Square, AudioLines, Play, Pause, Folder, Users, CloudLightning, SquareStack, Shuffle } from 'lucide-react';

// Props forwarded so call sites passing `className` (e.g. "h-5 w-5 text-t3")
// actually apply — the previous `() => <svg/>` no-arg shape silently dropped
// them. Default `size`/`strokeWidth` per-icon preserve the pre-migration pixel
// weight (lucide's strokeWidth lives in its 24-space; values chosen so the
// effective px weight ≈ the former hand-rolled stroke).
export const Ic = {
  // Dictation mic (STT_PLAN ST-4b): capsule + stand arc, self-drawn.
  mic: () => <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="5.75" y="1.5" width="4.5" height="8" rx="2.25"/><path d="M3.5 7.5a4.5 4.5 0 0 0 9 0"/><line x1="8" y1="12" x2="8" y2="14.5"/></svg>,
  sun:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="8" cy="8" r="3.2"/><line x1="8" y1="1" x2="8" y2="2.8"/><line x1="8" y1="13.2" x2="8" y2="15"/><line x1="1" y1="8" x2="2.8" y2="8"/><line x1="13.2" y1="8" x2="15" y2="8"/><line x1="3.2" y1="3.2" x2="4.3" y2="4.3"/><line x1="11.7" y1="11.7" x2="12.8" y2="12.8"/><line x1="11.7" y1="3.2" x2="12.8" y2="4.3"/><line x1="3.2" y1="11.7" x2="4.3" y2="12.8"/></svg>,
  moon:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M13 10.5A6.5 6.5 0 0 1 5.5 3a6.5 6.5 0 1 0 7.5 7.5z"/></svg>,
  // Coffee cup with handle + three steam wisps. SELF-DRAWN (intentionally not
  // migrated to lucide-react): the hollow-handle fill convention is part of the
  // app's visual language separating light (outline) from dark (filled) themes,
  // and lucide's `Coffee` lacks the hollowed handle subpath. See registry.ts.
  coffee:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6.67 1.33v1.33"/><path d="M9.33 1.33v1.33"/><path d="M4 1.33v1.33"/><path d="M10.67 5.33a0.67 0.67 0 0 1 0.67 0.67v5.33a2.67 2.67 0 0 1-2.67 2.67H4.67a2.67 2.67 0 0 1-2.67-2.67V6a0.67 0.67 0 0 1 0.67-0.67h9.33a2.67 2.67 0 1 1 0 5.33h-0.67"/></svg>,
  // Filled coffee cup — SELF-DRAWN (see `coffee` above): the handle is hollowed
  // via a second subpath + fillRule="evenodd" so the D-loop stays open against
  // the filled body. Icon convention: outlined = light theme, filled = dark.
  coffeeFilled:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6.67 1.33v1.33"/><path d="M9.33 1.33v1.33"/><path d="M4 1.33v1.33"/><path fill="currentColor" fillRule="evenodd" stroke="none" d="M10.67 5.33a0.67 0.67 0 0 1 0.67 0.67v5.33a2.67 2.67 0 0 1-2.67 2.67H4.67a2.67 2.67 0 0 1-2.67-2.67V6a0.67 0.67 0 0 1 0.67-0.67h9.33a2.67 2.67 0 1 1 0 5.33h-0.67ZM12.8 6a1.1 2 0 1 0 0 4a1.1 2 0 1 0 0-4"/></svg>,
  copy:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M11 5V3a1.5 1.5 0 0 0-1.5-1.5H3A1.5 1.5 0 0 0 1.5 3v6.5A1.5 1.5 0 0 0 3 11h2"/></svg>,
  edit:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M11.5 2.5l2 2L5 13l-2.5.5L3 11z"/></svg>,
  lock:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="7" width="10" height="7" rx="1.5"/><path d="M5.25 7V4.75a2.75 2.75 0 0 1 5.5 0V7"/></svg>,
  grip: (props?: { className?: string }) => <Grip size={18} strokeWidth={2.25} {...props} />,
  dices: (props?: { className?: string }) => <Dices size={13} strokeWidth={1.5} {...props} />,
  branch:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="4" cy="4" r="2"/><circle cx="12" cy="4" r="2"/><circle cx="4" cy="12" r="2"/><path d="M4 6v4"/><path d="M12 6v2.5A1.5 1.5 0 0 1 10.5 10H4"/></svg>,
  regen:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M13.5 8A5.5 5.5 0 1 1 10 3H13.5"/><polyline points="10,3 13.5,3 13.5,6.5"/></svg>,
  // Media-player "repeat the same thing again" loop (two arrowheads, rounded
  // rectangle) — deliberately distinct from `regen`'s single circular arrow:
  // MR-10's repeat-with-this-prompt arm sits BESIDE the AI regen in the slot
  // controls row and must read apart at a glance (owner 2026-09-18).
  repeat: (props?: { className?: string }) => <Repeat size={13} strokeWidth={2} {...props} />,
  caret:(d:string)=><svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.9" style={{transform:d==='l'?'rotate(180deg)':d==='d'?'rotate(90deg)':d==='u'?'rotate(270deg)':undefined}}><polyline points="6 3 11 8 6 13"/></svg>,
  // Lucide `Settings` — a real cog gear. Was a hand-drawn circle + 8 rays
  // that read as a phone-brightness sun (v1.2.1 mobile defect D7: users
  // tapped past it looking for "brightness"). The call site (AiQuickPill)
  // already names its tooltip `gearTooltip` — the intent was always a gear.
  settings: (props?: { className?: string }) => <Settings size={13} strokeWidth={2} {...props} />,
  menu:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="2" y1="4" x2="14" y2="4"/><line x1="2" y1="8" x2="10" y2="8"/><line x1="2" y1="12" x2="14" y2="12"/></svg>,
  plus:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"><line x1="8" y1="2" x2="8" y2="14"/><line x1="2" y1="8" x2="14" y2="8"/></svg>,
  tool:()=><svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="8" cy="8" r="2.5"/><path d="M8 2v1.5M8 12.5V14M2 8h1.5M12.5 8H14M3.76 3.76l1.06 1.06M11.18 11.18l1.06 1.06M11.18 3.76l1.06 1.06M3.76 11.18l1.06 1.06"/></svg>,
  del:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><polyline points="2 4 14 4"/><path d="M5 4V2.5h6V4"/><rect x="3" y="4" width="10" height="9.5" rx="1"/><line x1="6.5" y1="7" x2="6.5" y2="10.5"/><line x1="9.5" y1="7" x2="9.5" y2="10.5"/></svg>,
  close:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8"><line x1="3" y1="3" x2="13" y2="13"/><line x1="13" y1="3" x2="3" y2="13"/></svg>,
  ban: (props?: { className?: string }) => <Ban size={14} strokeWidth={2} {...props} />,
  wrench:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M10 2a4 4 0 0 0-3.9 4.8L2 11a1.5 1.5 0 0 0 0 2.1l.9.9A1.5 1.5 0 0 0 5 14l4.2-4.1A4 4 0 1 0 10 2z"/></svg>,
  key:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="6" cy="7" r="3.5"/><line x1="8.5" y1="9.5" x2="14" y2="15"/><line x1="11" y1="12" x2="13" y2="14"/></svg>,
  sliders:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><line x1="2" y1="4" x2="14" y2="4"/><line x1="2" y1="8" x2="14" y2="8"/><line x1="2" y1="12" x2="14" y2="12"/><circle cx="5" cy="4" r="1.8" fill="var(--bg)" strokeWidth="1.5"/><circle cx="10" cy="8" r="1.8" fill="var(--bg)" strokeWidth="1.5"/><circle cx="6" cy="12" r="1.8" fill="var(--bg)" strokeWidth="1.5"/></svg>,
  check:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="2 8 6 12 14 4"/></svg>,
  book:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M3 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3"/><path d="M3 2a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1"/><line x1="8" y1="2" x2="8" y2="14"/></svg>,
  user:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="8" cy="5.5" r="3"/><path d="M2 14c0-3.3 2.7-6 6-6s6 2.7 6 6"/></svg>,
  trace:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><polyline points="2,12 5,8 8,10 11,5 14,7"/><circle cx="14" cy="7" r="1.5" fill="currentColor" stroke="none"/></svg>,
  terminal:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><polyline points="3,4 7,8 3,12"/><line x1="8" y1="12" x2="14" y2="12"/></svg>,
  import:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M8 12V3M4 7l4-4 4 4M2 14h12"/></svg>,
  search:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><circle cx="7" cy="7" r="4.5"/><line x1="10.5" y1="10.5" x2="14.5" y2="14.5"/></svg>,
  stack:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"><polygon points="8 2 2 5 8 8 14 5 8 2"/><polyline points="2 8 8 11 14 8"/><polyline points="2 11 8 14 14 11"/></svg>,
  // Lucide `Globe` (was a hand-rescaled 16×16 copy; now native lucide).
  globe: (props?: { className?: string }) => <Globe size={13} strokeWidth={2} {...props} />,
  alert:()=><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2L1 14h14L8 2z"/><line x1="8" y1="6" x2="8" y2="10"/><circle cx="8" cy="12.5" r="0.5" fill="currentColor" stroke="none"/></svg>,
  ellipsis:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="3" r="1.5"/><circle cx="8" cy="8" r="1.5"/><circle cx="8" cy="13" r="1.5"/></svg>,
  download:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5"><path d="M8 2v9M4 7l4 4 4-4M2 14h12"/></svg>,
  // Lucide `Brain`, native 24×24, stroke 2 (lucide default — consistent with the
  // rest of the migrated set; the former hand-rolled copy used 1.5).
  brain: (props?: { className?: string }) => <Brain size={14} strokeWidth={2} {...props} />,
  // Lucide `Sparkles` (three 4-point stars), stroke 2 (lucide default,
  // consistent with the migrated set).
  sparkles: (props?: { className?: string }) => <Sparkles size={13} strokeWidth={2} {...props} />,
  // Filled sparkles — same Lucide `Sparkles` with fill + zero stroke.
  // Icon convention: outlined = light theme, filled = dark theme.
  sparklesFilled: (props?: { className?: string }) => <Sparkles size={13} fill="currentColor" stroke="none" strokeWidth={0} {...props} />,
  // Lucide `Star` (outline + filled via fill prop).
  star: (props?: { className?: string }) => <Star size={13} strokeWidth={2} {...props} />,
  starFilled: (props?: { className?: string }) => <Star size={13} fill="currentColor" stroke="none" strokeWidth={0} {...props} />,
  help:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"><circle cx="8" cy="8" r="6.5"/><path d="M6 6a2 2 0 0 1 3.5 1.3c0 1.2-1.5 1.5-1.5 2.2"/><circle cx="8" cy="12" r=".5" fill="currentColor"/></svg>,
  crown:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12l1-7 3.5 3L8 4l1.5 4L13 5l1 7H2z"/><line x1="2" y1="13" x2="14" y2="13"/></svg>,
  floppy:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="2" width="12" height="12" rx="1"/><rect x="5" y="2" width="6" height="4" rx="0.5"/><rect x="4.5" y="9" width="7" height="5" rx="0.5"/></svg>,
  eye:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z"/><circle cx="8" cy="8" r="2"/></svg>,
  // The eye's exact twin + a diagonal slash — the include-in-prompt toggle's
  // OFF state (owner ruling 2026-09-18, verbatim in the plan repo); same
  // stroke weight so on/off read as one glyph ± the slash at row size.
  eyeOff:()=><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><path d="M1 8s2.5-5 7-5 7 5 7 5-2.5 5-7 5-7-5-7-5z"/><circle cx="8" cy="8" r="2"/><line x1="2" y1="14" x2="14" y2="2"/></svg>,
  // Story calendar (DIRECTOR_DECK_CALENDAR_PLAN DK-9): the four day-part row
  // glyphs (sunrise/sun twins of the existing sun/moon set), the header's
  // clock line and the promotion flash, and the off-state's calendar glyph.
  sunrise:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 10.5a3.5 3.5 0 0 1 7 0"/><line x1="8" y1="3" x2="8" y2="5"/><line x1="3.05" y1="5.05" x2="4.4" y2="6.4"/><line x1="12.95" y1="5.05" x2="11.6" y2="6.4"/><line x1="1" y1="10.5" x2="2.5" y2="10.5"/><line x1="13.5" y1="10.5" x2="15" y2="10.5"/><line x1="2" y1="13.5" x2="14" y2="13.5"/></svg>,
  sunset:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M4.5 10.5a3.5 3.5 0 0 1 7 0"/><line x1="8" y1="2.5" x2="8" y2="4.5"/><line x1="3.05" y1="5.05" x2="4.4" y2="6.4"/><line x1="12.95" y1="5.05" x2="11.6" y2="6.4"/><line x1="1" y1="10.5" x2="2.5" y2="10.5"/><line x1="13.5" y1="10.5" x2="15" y2="10.5"/><line x1="2" y1="13.5" x2="14" y2="13.5"/><line x1="6" y1="3.5" x2="8" y2="5.5"/><line x1="10" y1="3.5" x2="8" y2="5.5"/></svg>,
  clock:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="6"/><polyline points="8 4.5 8 8 10.5 9.5"/></svg>,
  calendarEvent:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="3" width="12" height="11" rx="1.5"/><line x1="2" y1="6.5" x2="14" y2="6.5"/><line x1="5.5" y1="1.5" x2="5.5" y2="4"/><line x1="10.5" y1="1.5" x2="10.5" y2="4"/><rect x="5" y="9" width="2.4" height="2.4" rx="0.4" fill="currentColor" stroke="none"/></svg>,
  chat:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M2 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H5l-3 3V4z"/></svg>,
  plug:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 2v4M6 2v4M5 6h6M6 6v3.5a2.5 2.5 0 0 0 5 0V6"/><path d="M8.5 12v2M6 13h5"/></svg>,
  expand:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="1 5 1 1 5 1"/><polyline points="11 1 15 1 15 5"/><polyline points="15 11 15 15 11 15"/><polyline points="5 15 1 15 1 11"/></svg>,
  // Lucide `Crop` (was a hand-rescaled 16×16 copy; now native lucide).
  // Used by the "adjust thumbnail" action in the character editor.
  crop: (props?: { className?: string }) => <Crop size={13} strokeWidth={2} {...props} />,
  sortAlpha:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M3 2v8.5"/><path d="m1.2 8.8 1.8 1.8 1.8-1.8"/><path d="M7 4h6"/><path d="M7 8h4"/><path d="M7 12h2"/></svg>,
  sortRecent:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="6"/><polyline points="8 4 8 8 10.8 9.6"/></svg>,
  filter:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M2 3h12l-4.5 5v6.5l-3-1.5V8L2 3z"/></svg>,
  phone:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="1" width="8" height="14" rx="1.5"/><line x1="7" y1="13" x2="9" y2="13"/></svg>,
  widthNarrow:()=><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><line x1="2" y1="3" x2="10" y2="3"/><line x1="2" y1="6.5" x2="8.5" y2="6.5"/><line x1="2" y1="10" x2="10" y2="10"/><line x1="2" y1="13.5" x2="7" y2="13.5"/></svg>,
  widthMedium:()=><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><line x1="2" y1="3" x2="12.5" y2="3"/><line x1="2" y1="6.5" x2="11" y2="6.5"/><line x1="2" y1="10" x2="12.5" y2="10"/><line x1="2" y1="13.5" x2="9.5" y2="13.5"/></svg>,
  widthWide:()=><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"><line x1="1" y1="3" x2="14.5" y2="3"/><line x1="1" y1="6.5" x2="13" y2="6.5"/><line x1="1" y1="10" x2="14.5" y2="10"/><line x1="1" y1="13.5" x2="11.5" y2="13.5"/></svg>,
  target:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="3.5"/><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none"/><line x1="8" y1="1" x2="8" y2="3"/><line x1="8" y1="13" x2="8" y2="15"/><line x1="1" y1="8" x2="3" y2="8"/><line x1="13" y1="8" x2="15" y2="8"/></svg>,
  paperclip:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M14.5 7.5l-6 6a3.5 3.5 0 1 1-5-5l6-6a2 2 0 1 1 3 3l-6 6a.75.75 0 1 1-1-1l6-6"/></svg>,
  // Lucide `FileText`, native 24×24, stroke 2 for toolbar legibility at 13px.
  // Used by the mobile prompt-preset quick-switcher in InputArea.
  fileText: (props?: { className?: string }) => <FileText size={13} strokeWidth={2} {...props} />,
  // Lucide `Flame`, native 24×24, stroke 2 for picker legibility at 13px.
  flame: (props?: { className?: string }) => <Flame size={13} strokeWidth={2} {...props} />,
  // Filled flame — same Lucide `Flame` with fill + zero stroke.
  // Icon convention: outlined = light theme, filled = dark theme.
  flameFilled: (props?: { className?: string }) => <Flame size={13} fill="currentColor" stroke="none" strokeWidth={0} {...props} />,
  // Lucide `Images` (gallery stack). Used by the TopBar "Media" button (R5/D1).
  images: (props?: { className?: string }) => <Images size={13} strokeWidth={2} {...props} />,
  // Lucide `Send` (paper-plane). Used by the Media send-to-chat action (R5/D1).
  // NOTE: this is lowercase `send`; the PascalCase `Icons.Send` proxy mapping
  // still routes to `terminal` for backward compat. Use `Icons.send` for the
  // paper-plane glyph.
  send: (props?: { className?: string }) => <Send size={13} strokeWidth={2} {...props} />,
  // Up arrow inside a circle — used by the UpdateBadge (TopBar) to signal that
  // a newer GitHub release is available. Stroke-only so it inherits the
  // accent color in every theme.
  arrowUpCircle:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="6.5"/><line x1="8" y1="11" x2="8" y2="5"/><polyline points="5.5 7.5 8 5 10.5 7.5"/></svg>,
  // Clipboard with list lines — the Scene Tracker section icon (INS-2).
  clipboard:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="5" y="1.5" width="6" height="2.5" rx="0.5"/><path d="M10.5 2.5h2v12h-9v-12h2"/><path d="M5.5 8h5M5.5 11h3"/></svg>,
  // Checkmark in a circle — the Objective Tracker section icon (INS-2).
  checkCircle:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="8" cy="8" r="6"/><polyline points="5 8 7 10 11 6"/></svg>,
  // Checklist — a check beside a three-line list (the mockup's ti-list-check).
  // The story-plan proposal card's header glyph (DIRECTOR_MODE_DR-10a, mock
  // §1/§6) — a plan under review, distinct from the objective card's target.
  listCheck:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="1,4 3,6 6.2,2"/><line x1="8.5" y1="4" x2="15" y2="4"/><line x1="8.5" y1="8.5" x2="15" y2="8.5"/><line x1="8.5" y1="13" x2="15" y2="13"/></svg>,
  // Layout list — a leading square with a line beside it and two full lines
  // (the mockup's ti-layout-list reduced to the listCheck three-row rhythm).
  // The tracker-scene proposal card's header glyph (DIRECTOR_MODE DR-10b,
  // mock §6) — scene fields under review.
  layoutList:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><rect x="1" y="1" width="4.5" height="4.5" rx="1"/><line x1="8" y1="3.25" x2="15" y2="3.25"/><line x1="1" y1="8.5" x2="15" y2="8.5"/><line x1="1" y1="13.5" x2="15" y2="13.5"/></svg>,
  // Dice / Fate Die (DICE-F6) — D20 hexagon outline with an inner triangle facet.
  dice:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M8 1.33 L13.67 4.67 L13.67 11.33 L8 14.67 L2.33 11.33 L2.33 4.67 Z"/><path d="M8 5 L11 10 L5 10 Z" strokeOpacity="0.45"/></svg>,
  // Progress ring — a faint full track with a partial arc drawn over it. The
  // conventional "how much of an allowance is left" glyph; used by the chat
  // toolbar's provider-quota flyout.
  quota:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><circle cx="8" cy="8" r="6" strokeOpacity="0.3"/><path d="M8 2a6 6 0 0 1 4.24 10.24"/></svg>,
  // Counterclockwise curved arrow — the copilot editor's "Undo changes"
  // (revert to turn-start snapshot). Lucide undo-2 geometry scaled to 16.
  undo:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6 9.33 2.67 6 6 2.67"/><path d="M2.67 6h7a3.67 3.67 0 0 1 0 7.33H7.33"/></svg>,
  // Two opposing horizontal arrows — "swap" (swap W↔H) in the
  // IG per-mode size rows (IG-CF14). Lucide arrow-left-right at 16.
  swap:()=><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M12.67 4.67 15.33 7.33"/><path d="M3.5 7.33h11.83"/><path d="M12.67 10 15.33 7.33"/><path d="M3.33 11.33 0.67 8.67"/><path d="M12.5 8.67H0.67"/><path d="M3.33 6 0.67 8.67"/></svg>,
  // Fast-forward «>>» — the Continue-generation action (LS-4a): two right
  // triangles, the owner's "fast-forward" glyph, stroke-outline to match the
  // action-row icon language (copy/edit/regen).
  fastForward:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"><path d="M2.5 3.5v9L9 8z"/><path d="M8.5 3.5v9L15 8z"/></svg>,
  // Speech bubble + a little person — the «Discuss in the sidechat»
  // RP-message entry (SIDECHAT_PLAN SC-18; owner 2026-10-21 picked the
  // bubble-with-dots variant, 2026-10-22 she re-picked the dotless
  // larger-person variant for legibility at 11 px — SC-21c): the bubble's
  // lower-right corner is left open for the person, the person is filled,
  // the bubble stays outlined — the hand-drawn set's style (16-space, 1.5
  // stroke, round caps and joins).
  sidechatDiscuss:()=><svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M7 10.5H4.6L2 12.8V3.3A1.3 1.3 0 0 1 3.3 2h7.9A1.3 1.3 0 0 1 12.5 3.3V5"/><circle cx="12" cy="8.8" r="2" fill="currentColor" stroke="none"/><path d="M8.4 15.6A3.6 3.2 0 0 1 15.6 15.6Z" fill="currentColor" stroke="none"/></svg>,
  // Lucide `Volume2` — speaker for TTS narration; stroke 2 for toolbar legibility.
  speaker: (props?: { className?: string }) => <Volume2 size={13} strokeWidth={2} {...props} />,
  // Lucide `VolumeX` — muted twin of `speaker` for the playlist volume rail (RD-4).
  mute: (props?: { className?: string }) => <VolumeX size={13} strokeWidth={2} {...props} />,
  // Lucide `Square` — recording-stop for the dictation mic (ST-4b).
  square: (props?: { className?: string }) => <Square size={11} strokeWidth={2.4} {...props} />,
  // Lucide `Square` filled — stop button for active narration; filled block
  // signals "stop current playback" and pulses in the accent color when active.
  stopSquare: (props?: { className?: string }) => <Square size={11} fill="currentColor" stroke="none" strokeWidth={0} {...props} />,
  // Lucide `AudioLines` — voice-message record button (ST-6): waveform mic
  // input, distinct from the dictation capsule mic (which transcribes to text).
  audioLines: (props?: { className?: string }) => <AudioLines size={13} strokeWidth={2} {...props} />,
  // Lucide `Play` — audio draft-chip playback (listen to a recorded voice
  // note / attached audio file BEFORE sending it).
  play: (props?: { className?: string }) => <Play size={13} strokeWidth={2} {...props} />,
  // Lucide `Pause` — the playing twin of `play`.
  pause: (props?: { className?: string }) => <Pause size={13} strokeWidth={2} {...props} />,
  // Lucide `Film` — the director's film-strip glyph (DIRECTOR_MODE_PLAN DR-7,
  // mockup §3's ti-movie; owner ruling 2026-10-27: Film, not Clapperboard).
  // Used by the director's empty state (h-6 w-6, accent) and the OOC
  // hand-off row icon; adopts through the registry's usual lucide path
  // (native size/stroke, className passthrough).
  film: (props?: { className?: string }) => <Film size={13} strokeWidth={2} {...props} />,
  // Lucide `Folder` — «Открыть папку данных» in the About settings section
  // (SM-6); same lucide adoption path as film/play above.
  folder: (props?: { className?: string }) => <Folder size={13} strokeWidth={2} {...props} />,
  // Lucide `Users` — two people (the mockup's ti-users). The story-deck
  // encounter suit glyph (DIRECTOR_DECK_CALENDAR_PLAN DK-6, mockup §1's
  // suit set); same lucide adoption path as film/flame above.
  users: (props?: { className?: string }) => <Users size={13} strokeWidth={2} {...props} />,
  // Lucide `CloudLightning` — cloud with a bolt (the mockup's ti-cloud-storm).
  // The story-deck change suit glyph (DK-6); same adoption path.
  cloudStorm: (props?: { className?: string }) => <CloudLightning size={13} strokeWidth={2} {...props} />,
  // Lucide `SquareStack` — two stacked rounded rects (the mockup's ti-cards).
  // The deck header icon and the card-back seal (DK-6); same adoption path.
  cards: (props?: { className?: string }) => <SquareStack size={13} strokeWidth={2} {...props} />,
  // Lucide `Shuffle` — crossing arrows (the mockup's ti-arrows-shuffle).
  // The deck's draw-random action (DK-6/DK-7); same adoption path.
  shuffle: (props?: { className?: string }) => <Shuffle size={13} strokeWidth={2} {...props} />,
};

// Icon props actually used at call sites: `className` (any icon) and `direction`
// (Caret only). A plain functional type (not React.FC) keeps it overlap-
// compatible with the `Ic` values (`() => JSX.Element`, no args) for the proxy
// cast below, while still accepting the Caret adapter that reads `direction`.
type IconComponent = (props?: { direction?: string; className?: string }) => React.ReactElement;

// Backward-compat proxy: Icons.XXX → Ic.xxx
// Handles PascalCase→camelCase, Trash→del, Send→terminal, Caret prop adapter

/** The proxy target: the REAL Ic shape (so the Trash→del / Send→terminal
 *  reads are checked members — a typo there is a compile error) widened with
 *  the string index the alias contract promises. `caret` is carried in its
 *  IconComponent adapter form so both views agree (its raw `(d: string)`
 *  signature is the one member the IconComponent surface cannot carry). */
type IconRegistry = Record<string, IconComponent> & Omit<typeof Ic, "caret"> & { caret: IconComponent };

const iconRegistry: IconRegistry = {
  ...Ic,
  caret: (props?: { direction?: string }) => Ic.caret(props?.direction ?? "r"),
};

export const Icons: Record<string, IconComponent> = new Proxy(iconRegistry, {
  get(target, prop: string) {
    // Special key mappings
    if (prop === 'Trash') return target.del;
    if (prop === 'Send') return target.terminal;
    // Caret adapter: prod calls <Icons.Caret direction="d" />
    // maket Ic.caret expects a plain string: Ic.caret('d')
    if (prop === 'Caret') {
      return (props: { direction?: string }) => Ic.caret(props.direction ?? 'r');
    }
    // Direct match first
    if (target[prop]) return target[prop];
    // PascalCase → camelCase fallback
    const lower = prop.charAt(0).toLowerCase() + prop.slice(1);
    if (target[lower]) return target[lower];
    return undefined;
  }
});
