import type { SessionUser } from '@civitai/auth';

declare global {
  namespace App {
    interface Error {
      message: string;
    }
    interface Locals {
      // Set by the guard in hooks.server.ts before any route runs. Public paths skip the guard and
      // must not read it.
      user: SessionUser;
      // Only on the dev-login bypass, where `user` is a stub with no orchestrator token of its own.
      devPreview?: boolean;
    }
  }
}

export {};
