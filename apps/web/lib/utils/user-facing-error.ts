import { noticeText, type Notice } from "@/lib/i18n/notice";

/** An error whose notice was written for the user and is safe to render. Its message is the
 *  English wording, for logs only: the screen words the notice in the reader's language. */
export class UserFacingError extends Error {
  constructor(
    readonly notice: Notice,
    readonly requestId?: string
  ) {
    super(noticeText(notice, "en"));
    this.name = "UserFacingError";
  }
}
