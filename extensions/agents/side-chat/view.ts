import { getSelectListTheme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  getKeybindings,
  matchesKey,
  ScrollView,
  truncateToWidth,
  VStack,
  type TUI,
} from "@earendil-works/pi-tui";
import { paintStatusLines } from "../../_shared/agent-runtime/ui/status-line-render.js";
import { canSwitchChats, guardCommandCenterInput } from "../fleet/command-center/editor.js";
import { NativeAgentConversation } from "../fleet/screens/native-conversation.js";
import { sideCommands, type SideChat } from "./chat.js";
import type { SideSession } from "./session.js";

/** Keep this editor and viewport mounted in memory across menu visits and F2 switches. */
export class SideChatView {
  readonly input: Editor;
  readonly root: VStack;
  #notice = "";
  #confirmClose = false;

  constructor(
    readonly session: SideSession,
    chat: SideChat,
    tui: TUI,
    cwd: string,
    menu: () => void,
    main: () => void,
    close: () => void,
  ) {
    const history = new NativeAgentConversation(() => session.history, tui, cwd);
    const replies = new NativeAgentConversation(() => session.messages, tui, cwd);
    const transcript = new ScrollView(
      {
        invalidate() {
          history.invalidate();
          replies.invalidate();
        },
        render(width) {
          return [
            ...history.render(width),
            truncateToWidth("── Side chat · separate from main ──", width),
            ...replies.render(width),
          ];
        },
      },
      { primary: true, follow: "end", scrollbar: "auto" },
    );
    const input = new Editor(tui, { borderColor: (text) => text, selectList: getSelectListTheme() });
    this.input = input;
    const cancel = () => {
      void session.cancel().catch((error) => {
        this.#notice = String(error);
        tui.requestRender();
      });
    };
    input.onSubmit = (text) => {
      const question = text.trim();
      if (!question) return;
      this.#notice = "";
      if (question === "/ps") return menu();
      if (question === "/ps main") return main();
      if (question === "/cancel") return cancel();
      if (question === "/close" || question === "/exit") {
        if (!session.busy) return close();
        this.#confirmClose = true;
      } else if (sideCommands.some((name) => question === "/" + name || question.startsWith("/" + name + " "))) {
        this.#notice = "Already in side chat. Type your follow-up directly.";
      } else if (session.busy) {
        input.setText(text);
        this.#notice = "Still responding. Wait or press Ctrl+C to cancel the reply.";
      } else {
        input.addToHistory(text);
        transcript.scrollToEnd();
        chat.send(session, question);
      }
      tui.requestRender();
    };
    guardCommandCenterInput(input, menu, () => {
      main();
      return true;
    });
    const navigate = input.handleInput.bind(input);
    input.handleInput = (data) => {
      if (this.#confirmClose) {
        if (matchesKey(data, "y")) return close();
        if (matchesKey(data, "escape") || matchesKey(data, "n")) this.#confirmClose = false;
        tui.requestRender();
        return;
      }
      if (matchesKey(data, "ctrl+c")) return cancel();
      if (getKeybindings().matches(data, "app.tools.expand")) {
        history.toggleToolsExpanded();
        replies.toggleToolsExpanded();
        return;
      }
      navigate(data);
    };
    this.root = new VStack([
      { component: transcript, basis: 0, grow: 1, minSize: 1 },
      { component: input, grow: 0, shrink: 0, minSize: 1 },
      {
        component: {
          invalidate() {},
          render: (width) => {
            const note = this.#confirmClose ? "Stop reply and close side chat? Y / N" : this.#notice || session.error;
            const mainHint = canSwitchChats() ? "F2 → Main" : "/ps main";
            const hints = `Side chat · ${chat.status()} · ${mainHint} · ← menu · /close`;
            return [
              ...(note ? [truncateToWidth(note.replace(/[\x00-\x1f\x7f]/g, " "), width)] : []),
              ...paintStatusLines([truncateToWidth(hints, width)], width),
            ];
          },
        },
        grow: 0,
        shrink: 0,
      },
    ]);
  }
}
