import "bun";

declare module "bun" {
  interface Env {
    FAKE_SQLGO_MODE?: string;
    FAKE_SQLGO_DOC?: string;
    FAKE_SQLGO_ROWS?: string;
  }
}
