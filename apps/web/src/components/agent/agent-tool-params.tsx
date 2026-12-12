"use client";

import type { AgentToolInfo } from "@/lib/agent-presets";
import { useI18n } from "@/lib/i18n";

interface JsonSchemaProperty {
  type?: string | string[];
  enum?: unknown[];
  default?: unknown;
  description?: string;
}

export function schemaProperties(parameters: unknown): Record<string, JsonSchemaProperty> {
  const schema = parameters as { properties?: Record<string, JsonSchemaProperty> } | null;
  return schema?.properties ?? {};
}

/**
 * Per-tool default arguments editor.
 *
 * Values are merged **under** the model's arguments at execution time
 * (`{...defaults, ...modelArgs}`), so this is a form default, not an override.
 */
export function ToolParamEditor({
  tool,
  values,
  disabled,
  onChange,
}: {
  tool: AgentToolInfo;
  values: Record<string, unknown>;
  disabled: boolean;
  onChange: (key: string, value: unknown) => void;
}) {
  const { t } = useI18n();
  const properties = Object.entries(schemaProperties(tool.parameters));
  if (properties.length === 0) return null;

  return (
    <section className="mt-3">
      <h3 className="text-[10px] text-faint">{t("agentManage.paramsTitle")}</h3>
      <p className="text-[9px] text-faint">{t("agentManage.paramsHint")}</p>
      <div className="mt-1 space-y-1">
        {properties.map(([key, spec]) => {
          const current = values[key];
          const raw = current === undefined ? "" : String(current);
          const types = Array.isArray(spec.type) ? spec.type : [spec.type];
          const isNumber = types.includes("number") || types.includes("integer");
          const isBoolean = types.includes("boolean");
          const controlId = `tool-param-${key}`;
          const clear = (): void => onChange(key, undefined);
          return (
            <div key={key} className="flex items-center gap-2 text-[10px] text-faint">
              <label
                htmlFor={controlId}
                className="w-24 shrink-0 font-mono"
                title={spec.description}
              >
                {key}
              </label>
              {spec.enum !== undefined ? (
                <select
                  id={controlId}
                  value={raw}
                  disabled={disabled}
                  aria-label={key}
                  onChange={(event) =>
                    event.target.value.length === 0 ? clear() : onChange(key, event.target.value)
                  }
                  className="h-6 min-w-0 flex-1 rounded border border-border/70 bg-surface px-1 text-[10px] text-foreground disabled:opacity-60"
                >
                  <option value="">{t("agentManage.paramUndefined")}</option>
                  {spec.enum.map((option) => (
                    <option key={String(option)} value={String(option)}>
                      {String(option)}
                    </option>
                  ))}
                </select>
              ) : isBoolean ? (
                <select
                  id={controlId}
                  value={raw}
                  disabled={disabled}
                  aria-label={key}
                  onChange={(event) =>
                    event.target.value.length === 0
                      ? clear()
                      : onChange(key, event.target.value === "true")
                  }
                  className="h-6 min-w-0 flex-1 rounded border border-border/70 bg-surface px-1 text-[10px] text-foreground disabled:opacity-60"
                >
                  <option value="">{t("agentManage.paramUndefined")}</option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  id={controlId}
                  value={raw}
                  disabled={disabled}
                  aria-label={key}
                  inputMode={isNumber ? "numeric" : "text"}
                  onChange={(event) =>
                    event.target.value.length === 0
                      ? clear()
                      : onChange(key, isNumber ? Number(event.target.value) : event.target.value)
                  }
                  className="h-6 min-w-0 flex-1 rounded border border-border/70 bg-surface px-1 text-[10px] text-foreground disabled:opacity-60"
                />
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
