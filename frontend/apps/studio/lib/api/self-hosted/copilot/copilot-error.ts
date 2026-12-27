/** A refusal of Project Copilot that a person reads. `code` is for the panel to act on. */
export class CopilotError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "CopilotError";
  }
}
