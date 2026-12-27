/** A refusal with the HTTP status to answer with. Its message is meant for the person. */
export class TeamError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}
