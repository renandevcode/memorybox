import { redactText } from '@memorybox/redaction';

export type TelegramChatType = 'private' | 'group' | 'supergroup' | 'channel';

export interface TelegramUser {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly username?: string;
}

export interface TelegramChat {
  readonly id: number;
  readonly type: TelegramChatType;
}

export interface TelegramMessage {
  readonly message_id: number;
  readonly date: number;
  readonly chat: TelegramChat;
  readonly from?: TelegramUser;
  readonly text?: string;
}

export interface TelegramCallbackQuery {
  readonly id: string;
  readonly from: TelegramUser;
  readonly message?: TelegramMessage;
  readonly data?: string;
}

export interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: TelegramMessage;
  readonly callback_query?: TelegramCallbackQuery;
}

export interface TelegramInlineKeyboardButton {
  readonly text: string;
  readonly callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  readonly inline_keyboard: ReadonlyArray<readonly TelegramInlineKeyboardButton[]>;
}

export interface GetUpdatesParams {
  readonly offset?: number;
  readonly timeout?: number;
  readonly limit?: number;
  readonly allowed_updates?: readonly string[];
}

export interface SendMessageParams {
  readonly chat_id: number;
  readonly text: string;
  readonly reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface EditMessageTextParams {
  readonly chat_id: number;
  readonly message_id: number;
  readonly text: string;
  readonly reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface EditMessageReplyMarkupParams {
  readonly chat_id: number;
  readonly message_id: number;
  readonly reply_markup: TelegramInlineKeyboardMarkup;
}

export interface AnswerCallbackQueryParams {
  readonly callback_query_id: string;
  readonly text?: string;
  readonly show_alert?: boolean;
}

export interface TelegramBotApiClient {
  getUpdates(params: GetUpdatesParams): Promise<readonly TelegramUpdate[]>;
  sendMessage(params: SendMessageParams): Promise<TelegramMessage>;
  editMessageText(params: EditMessageTextParams): Promise<void>;
  editMessageReplyMarkup(params: EditMessageReplyMarkupParams): Promise<void>;
  answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<void>;
}

interface TelegramApiResponse<T> {
  readonly ok: boolean;
  readonly result?: T;
  readonly description?: string;
  readonly error_code?: number;
}

export interface HttpTelegramBotApiClientOptions {
  readonly botToken: string;
  readonly baseUrl?: string;
  readonly requestTimeoutMs?: number;
  readonly fetchImpl?: typeof globalThis.fetch;
}

/**
 * Concrete HTTP Telegram Bot API client using Node 22 built-in `fetch` (zero external deps).
 * Strictly long-polling (`getUpdates`), never exposes raw bot tokens in thrown errors (SEC-008).
 */
export class HttpTelegramBotApiClient implements TelegramBotApiClient {
  private readonly botToken: string;
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: HttpTelegramBotApiClientOptions) {
    if (options.botToken.trim().length === 0) {
      throw new Error('Telegram botToken cannot be empty');
    }
    this.botToken = options.botToken;
    this.baseUrl = (options.baseUrl ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.requestTimeoutMs = options.requestTimeoutMs ?? 35_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private async callMethod<T>(method: string, body: Record<string, unknown>): Promise<T> {
    const url = `${this.baseUrl}/bot${this.botToken}/${method}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const safeMsg = redactText(msg.replaceAll(this.botToken, '[REDACTED_BOT_TOKEN]')).redacted;
      throw new Error(`Telegram Bot API "${method}" network error: ${safeMsg}`);
    }

    const parsed = (await response.json()) as TelegramApiResponse<T>;
    if (!response.ok || !parsed.ok) {
      const desc = redactText(
        (parsed.description ?? `HTTP ${response.status}`).replaceAll(
          this.botToken,
          '[REDACTED_BOT_TOKEN]',
        ),
      ).redacted;
      throw new Error(`Telegram Bot API "${method}" failed: ${desc}`);
    }

    return parsed.result as T;
  }

  async getUpdates(params: GetUpdatesParams): Promise<readonly TelegramUpdate[]> {
    return this.callMethod<TelegramUpdate[]>('getUpdates', {
      offset: params.offset,
      timeout: params.timeout,
      limit: params.limit,
      allowed_updates: params.allowed_updates,
    });
  }

  async sendMessage(params: SendMessageParams): Promise<TelegramMessage> {
    return this.callMethod<TelegramMessage>('sendMessage', {
      chat_id: params.chat_id,
      text: params.text,
      reply_markup: params.reply_markup,
    });
  }

  async editMessageText(params: EditMessageTextParams): Promise<void> {
    await this.callMethod<unknown>('editMessageText', {
      chat_id: params.chat_id,
      message_id: params.message_id,
      text: params.text,
      reply_markup: params.reply_markup,
    });
  }

  async editMessageReplyMarkup(params: EditMessageReplyMarkupParams): Promise<void> {
    await this.callMethod<unknown>('editMessageReplyMarkup', {
      chat_id: params.chat_id,
      message_id: params.message_id,
      reply_markup: params.reply_markup,
    });
  }

  async answerCallbackQuery(params: AnswerCallbackQueryParams): Promise<void> {
    await this.callMethod<unknown>('answerCallbackQuery', {
      callback_query_id: params.callback_query_id,
      text: params.text,
      show_alert: params.show_alert,
    });
  }
}
