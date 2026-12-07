import type { BeforeAgentStartEvent, InputEvent } from "@earendil-works/pi-coding-agent";

/** A user-shaped message isn't enough to authorize publication: extensions
 * can send those, as well as custom turns. Match an actual Pi user input. */
export function publicationTurn() {
  let input: string | undefined;
  let human = false;
  return {
    input(event: InputEvent, idle: boolean) {
      human = false;
      input = idle && !event.streamingBehavior && (event.source === "interactive" || event.source === "rpc") ? event.text : undefined;
    },
    start(event: BeforeAgentStartEvent) {
      human = event.messageType === "user" && input !== undefined && input === event.prompt;
      input = undefined;
    },
    human() { return human; },
    reset() { input = undefined; human = false; },
  };
}
