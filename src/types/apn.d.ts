declare module 'apn' {
  import { EventEmitter } from 'events';

  interface ProviderOptions {
    token?: {
      key: string;
      keyId: string;
      teamId: string;
    };
    production?: boolean;
  }

  interface Notification {
    alert?: string | { title: string; body: string; subtitle?: string };
    topic: string;
    payload?: any;
    priority?: 'high' | 'low' | number;
    collapseId?: string;
  }

  interface NotificationResult {
    sent: Array<{ uuid: string }>;
    failed: Array<{ error: { message: string; status?: number } }>;
  }

  class Provider extends EventEmitter {
    constructor(options: ProviderOptions);
    send(notification: Notification, token: string): Promise<NotificationResult>;
  }

  export = Provider;
}
