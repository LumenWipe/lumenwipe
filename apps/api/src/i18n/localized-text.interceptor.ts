import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from "@nestjs/common";
import { map, type Observable } from "rxjs";
import { currentLocale } from "@/common/request-context";
import { localize } from "./localize";

/** Writes a route's localized text in the language the request negotiated. */
@Injectable()
export class LocalizedTextInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((body: unknown) => localize(body, currentLocale())));
  }
}
