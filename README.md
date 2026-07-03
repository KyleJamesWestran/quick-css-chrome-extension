# Quick CSS Inspector

A tiny Chrome/Edge extension. Toggle it on, then hover any element to see its CSS
— colors (with swatches), border-radius, font, spacing, shadows, and dimensions —
in a tooltip that follows your cursor.

## Install (unpacked, for development)

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode** (top-right).
3. Click **Load unpacked** and select this `quick-css` folder.
4. Pin the extension from the puzzle-piece menu so its icon is visible.

## Use

- Press **Right Alt + I** (or click the toolbar icon) to toggle inspection on/off.
  The toolbar icon turns **green** when active and is **grey** when off.
- **Hover** elements to read their styles. The tooltip follows the cursor and stays
  out of its way.
- **Right Alt + I** again to turn it off. (**Esc** only releases a pinned element —
  see below — it does not exit the inspector.)

Reloading a page turns it off; just toggle again.

### CSS variables

When a property's value comes from a CSS custom property, the panel shows the
**variable name** (e.g. `--yellow`) as a chip next to its resolved value. Detection
reads the actual matched CSS rules + inline styles and respects the cascade
(specificity, then source order) and active `@media` queries — so it shows the
variable that actually wins, including ones used inside shorthands like
`padding`, `margin`, and `border`.

### Box-model overlay

Click the **Box model** chip at the bottom of the panel to visualise the hovered
element's spacing, DevTools-style:

- **Margin** (orange), **border** (yellow), **padding** (green) and the inner
  **content** box (blue) are each shaded over the element.
- Every band is labelled with its **pixel size** (per side for margin/padding/border),
  and the content box shows its **width × height**.

The toggle works during plain hover as well as when an element is pinned, and your
choice is **remembered** across pages. Toggle it off to return to the plain highlight.

### Live editing

1. While inspecting, **click an element** to *pin* it. Tracking pauses and the panel
   becomes interactive (the click is swallowed, so links/buttons won't fire).
2. **Click any value** in the panel to edit it. You get an input pre-filled with the
   current value — the `var(--…)` source if the value used a variable, otherwise the
   computed value.
3. A **filterable suggestion list** appears, tailored to the property:
   - **Fonts** for `font-family`, **named colors** (with swatches) for color
     properties, and sensible presets for `display`, `font-weight`, `text-align`, etc.
   - **All CSS variables** on the page, shown as `var(--name)` with their resolved
     value. If the current value uses e.g. `--pad-lg`, its siblings (`--pad-sm`, …)
     are floated to the top.
   - You can always just **type a raw value** like `50px`.
4. Changes apply **live** as you type/select. **Enter** keeps the change,
   **↑/↓** navigate suggestions, **Esc** cancels and restores the original.
5. **Esc** (when not editing) releases the pin and resumes hover-tracking. It never
   turns the inspector off — use **Right Alt + I** for that.

Edits are applied as inline styles on the element and are not persisted — reloading
the page restores the original CSS.

### Editing content (text / value)

The panel also shows an editable **content** row when the pinned element holds text
you can change:

- For **form fields** (`<input>` text-like types, `<textarea>`) the row is labelled
  **value** and edits the field's `.value`.
- For a **text-only element** (one with no child elements, e.g. a heading, paragraph,
  link, or button label) the row is labelled **text** and edits its `.textContent`.

Click the row to open a multi-line editor. Changes apply **live** as you type;
**Enter** keeps them, **Shift + Enter** inserts a newline, **Esc** cancels and restores
the original. Like style edits, content changes are in-page only and reset on reload.

Elements that contain other elements are left alone, so editing never clobbers nested
markup.

## Notes / limitations

- Doesn't run on browser pages (`chrome://`, the Web Store) — Chrome blocks injection there.
- Elements inside `<iframe>`s and shadow DOM aren't deeply traversed in this v1.
- Displayed values are *resolved* (`getComputedStyle`, e.g. `font-size` in px), except
  that CSS variable usage is recovered from the source rules and shown as chips.
- Variable detection skips cross-origin stylesheets (their rules aren't readable from
  script) and approximates specificity rather than computing it exactly.

## Files

| File | Purpose |
|------|---------|
| `manifest.json` | Extension config (Manifest V3). |
| `background.js`  | Service worker — owns on/off state, toggles the active tab, manages the badge. |
| `content.js`     | Inspector logic — hover tracking, computed-style readout, overlay UI. |
| `content.css`    | Styles for the highlight box and tooltip panel. |
