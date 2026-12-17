"use client";
import type { Claim } from "@epoch/agent/knowledge";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { articleURL } from "@/lib/knowledge";
import { control, NoteEditor } from "./note-editor";
export function SaveNote(props: { name: string; content: string } | { claim: Claim }) {
  const { t } = useI18n();
  const cache = useQueryClient();
  const [id, setId] = useState("");
  const [open, setOpen] = useState(false);
  return id ? (
    <a href={articleURL("business", id)} className="ml-2 text-accent">
      {t("kb.open")} ↗
    </a>
  ) : (
    <>
      <button type="button" onClick={() => setOpen(true)} className={control}>
        {t("kb.import")}
      </button>
      {open ? (
        <NoteEditor
          note={null}
          seed={"claim" in props ? props.claim : undefined}
          source={"name" in props ? props : undefined}
          onClose={() => setOpen(false)}
          onSave={(key) => {
            setId(key);
            setOpen(false);
            void cache.invalidateQueries({ queryKey: ["knowledge"] });
          }}
        />
      ) : null}
    </>
  );
}
