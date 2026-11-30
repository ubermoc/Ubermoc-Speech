/**
 * The Controllers section of the panel: one row per physical controller, each with its
 * own activator, plus the "any controller" (global) activator row that already existed.
 *
 * Why this exists: a controller button pressed anywhere used to mean the same thing on
 * every pad, so two identical pads could never have different activators. The backend now
 * names each physical controller (`pad:<deviceid>/<BUTTON>` tokens) and can tell which pad
 * a press came from - except for the buttons the Steam interface forwards, which arrive
 * without a controller. So a controller's own activator must be recorded on that
 * controller, and the row that is being pressed lights up so two identical pads can be
 * told apart without reading ids.
 */
import { Field, PanelSectionRow, ButtonItem } from "@decky/ui";

/**
 * Text for whatever the backend says is held. The backend builds every controller token
 * itself and already hands the panel plain words for them, so there is no name table to
 * keep in step here - a token that somehow arrives untranslated simply shows its own text,
 * which is still readable.
 */
export function heldText(label: string | undefined): string {
  return (label || "")
    .split(" + ")
    .map((t) => (t.startsWith("key:") || t.startsWith("mouse:") ? t.slice(t.indexOf(":") + 1) : t))
    .join(" + ");
}

export interface ControllerInfo {
  id: string;
  name: string;
  kind: string;
  where: string;
  tokens: string[];
  label: string;
  warnings: string[];
  held: string[];
  usable: boolean;
}

export interface ControllerList {
  controllers: ControllerInfo[];
  activity: Record<string, string[]>;
  global: string;
}

/**
 * One controller's row: its name, what it is used for, and its own Record / Change /
 * Clear activator box - the same 15-second recorder the global activator uses, passed
 * in as `renderCapture` so there is only one such box on screen at a time.
 *
 * `pressed` lights the row up while that pad is being held; `listening` is true while this
 * very row is recording.
 */
export function controllerRows(
  c: ControllerInfo,
  props: {
    pressed: boolean;
    listening: boolean;
    secondsLeft: number;
    message: string;
    renderCapture: () => JSX.Element | null;
    onRecord: () => void;
    onClear: () => void;
    onCancel: () => void;
  },
): JSX.Element[] {
  const lit = props.pressed || props.listening;
  const status = props.listening
    ? `Recording... ${props.secondsLeft}s`
    : c.label
      ? `Own activator: ${heldText(c.label)}`
      : "Uses the global activator";
  const note = props.message || c.warnings[0] || "";
  return [
    <PanelSectionRow key={`${c.id}-head`}>
      <Field
        label={`${lit ? "* " : ""}${c.name}`}
        description={
          `${props.pressed ? "Being pressed now - " : ""}` +
          (c.usable
            ? "dictation can be started on this controller"
            : "this controller cannot start dictation on its own: the activator in use is " +
              "made only of controller buttons, and those are shared by every controller of " +
              "the same kind. Record this controller's own activator, or add a key or mouse " +
              "button to the global one.") +
          (c.where ? ` (${c.where})` : "")
        }
      >
        {status}
      </Field>
    </PanelSectionRow>,
    ...(props.listening
      ? [<PanelSectionRow key={`${c.id}-cap`}>{props.renderCapture()}</PanelSectionRow>]
      : [
          <PanelSectionRow key={`${c.id}-record`}>
            <ButtonItem layout="below" onClick={() => props.onRecord()} description={note || undefined}>
              {c.label ? `Change activator on ${c.name}` : `Record activator on ${c.name}`}
            </ButtonItem>
          </PanelSectionRow>,
          ...(c.label
            ? [
                <PanelSectionRow key={`${c.id}-clear`}>
                  <ButtonItem layout="below" onClick={props.onClear}>
                    Clear activator on {c.name}
                  </ButtonItem>
                </PanelSectionRow>,
              ]
            : []),
        ]),
  ];
}

/** The header line of the section, so the panel body stays short. */
export function controllersHeader(count: number): JSX.Element {
  return (
    <PanelSectionRow key="controllers-intro">
      <Field
        label="Controllers"
        description={
          count === 0
            ? "No controller found. Plug one in and open this page again."
            : `${count} controller${count === 1 ? "" : "s"} found. Each one can have its own ` +
              "activator: press a button on a controller and its row lights up, so two " +
              "identical pads can be told apart. A controller you unplug keeps its activator " +
              "and simply cannot fire until it is plugged in again."
        }
      >
        {count === 0 ? "None" : `${count} connected`}
      </Field>
    </PanelSectionRow>
  );
}
