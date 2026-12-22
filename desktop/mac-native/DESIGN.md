# Yomi for macOS: design rules

The values live in `EnterpriseTheme` (`App/MainWindowView.swift`). The shared
controls live in `Design/YomiControls.swift`. This page says which one to use.
When a rule and a screen disagree, change the screen.

## Page frame

The window has a transparent titlebar, so macOS draws the window buttons and the
toolbar on top of the page.

- Every page starts below `Layout.titlebarSafeInset` (36 pt).
- A header is `Layout.headerHeight` (60 pt) high and ends in one hairline, so the
  line sits at 96 pt on every page and in every pane.
- The chat list stays on screen. Settings, integrations and the Yomi chat open in
  the pane beside it with `YomiPane`. Only a piece of work in progress takes the
  whole window, because it has its own two columns.
- A pane with its own header content uses `.yomiHeaderBar()`.
- The header stays at the top. Short content never moves it.
- Content fills the width of its pane, with 28 pt at the sides. When the window
  grows, the rows grow. Do not centre a narrow column in a wide pane: that is a
  web page, not an app window.
- A group of rows uses `.yomiGroupedRows()`.
- Choosing a chat or a filter in the list closes the open page.

## Colour

| Token | Use |
|---|---|
| `accent` | Fills only: the main button, the selected row, your own message |
| `accentForeground` | Accent as text or as a symbol |
| `onAccent` | Text and symbols on an `accent` fill |
| `text`, `secondaryText` | All other text |
| `quietFill`, `quietFillHover` | Small controls and grouped rows |
| `hairline` | Lines and outlines |
| `positive` | A state that the app checked and found good |
| `attentionNow`, `attentionToday`, `attentionKnow` | The three attention levels |

- Text has a contrast of at least 4.5:1 in the light and the dark appearance.
- Do not use system blue, `Color.green`, or a fixed white overlay.
- Put `.yomiThemed()` on the root view of every window. Native switches, links
  and text cursors take their colour from it.

## Buttons

- `.yomiPrimary`: the one main action of a view.
- `.yomiSecondary`: any action next to it.
- `.plain`: symbol buttons. They need a tooltip and an accessibility label.
- `.yomiMenuPicker()`: every menu. Its value uses the text colour, because the
  accent is a fill colour.
- `.borderedProminent` is not used. It takes the accent colour from System
  Settings, which is blue on most Macs.
- When Yomi asks for permission, the narrowest permission is the primary button.

## Type

Text is at least 12 pt. Symbols may be smaller. A page title is 18 pt bold and a
section title is 16 pt. Do not add a small label above a title that says the same
thing.

## State

- Show a good state only after a check. "Yomi added" means that the tool's own
  settings file names Yomi.
- Idle is `secondaryText`, not `positive`.
- Say the state in words as well as in colour.

## Languages

Check each page in Traditional Chinese, English and Japanese at 840 x 600.
English is the longest. A label may wrap to a second line, but a date or a button
label stays on one line. Side-by-side cards have the same height.
