declare module 'firebase-admin' {
  import * as admin from 'firebase-admin';
  export = admin;
}

declare module 'firebase-admin/app' {
  interface AppOptions {
    credential: {
      cert: (path: string) => any;
      key?: string;
      keyId?: string;
      teamId?: string;
    };
    databaseURL?: string;
  }

  interface App {
    delete(): Promise<void>;
    messaging(): admin.messaging.Messaging;
  }

  function initializeApp(options: AppOptions): App;
  function getApps(): App[];

  export { App, AppOptions, initializeApp, getApps };
}

declare module 'firebase-admin/messaging' {
  interface TokenMessage {
    token: string;
    notification?: {
      title: string;
      body: string;
      imageUrl?: string;
    };
    data?: Record<string, string>;
    webpush?: {
      headers: Record<string, string>;
      notification: {
        title: string;
        body: string;
        icon?: string;
        badge?: string;
        image?: string;
        sound?: string;
        click_action?: string;
        tag?: string;
        color?: string;
        data?: Record<string, string>;
      };
    };
  }

  interface TopicMessage {
    topic: string;
    notification?: {
      title: string;
      body: string;
    };
    data?: Record<string, string>;
  }

  interface Messaging {
    send(message: TokenMessage | TopicMessage): Promise<string>;
    subscribeToTopic(token: string, topic: string): Promise<void>;
    unsubscribeFromTopic(token: string, topic: string): Promise<void>;
  }

  export { TokenMessage, TopicMessage, Messaging };
}
