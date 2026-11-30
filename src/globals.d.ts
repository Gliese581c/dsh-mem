/** Ambient declarations for the browser module loader. */

interface DshModuleFactory {
  (require: (id: string) => any): {
    inject: string[];
    apply(ctx: any): void;
  };
}

interface Window {
  __ModuleLoader__: {
    load(spec: { id: string; factory: DshModuleFactory }): void;
  };
}
