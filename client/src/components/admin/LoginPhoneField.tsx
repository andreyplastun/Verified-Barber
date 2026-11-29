import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";

type State = { hasAccount: boolean; ambiguous: boolean; phone: string | null; source: "admin" | "claim" | null };

/** The WhatsApp number an existing specialist account signs in with (including old @who.kz accounts). */
export function LoginPhoneField({ specialistId }: { specialistId: number }) {
  const [state, setState] = useState<State | null>(null);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const url = `/api/admin/specialists/${specialistId}/login-phone`;

  useEffect(() => {
    let alive = true;
    setState(null);
    setNote(null);
    fetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: State) => {
        if (!alive) return;
        setState(d);
        setValue(d.phone ?? "");
      })
      .catch(() => alive && setNote({ ok: false, text: "Не удалось загрузить номер для входа" }));
    return () => {
      alive = false;
    };
  }, [url]);

  async function save(phone: string | null) {
    setBusy(true);
    setNote(null);
    try {
      const r = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phone }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw Error(d.message || "Не удалось сохранить");
      setState((s) => (s ? { ...s, phone: d.phone, source: d.phone ? "admin" : null } : s));
      setValue(d.phone ?? "");
      setNote({ ok: true, text: d.phone ? "Сохранено. Специалист может входить по коду." : "Номер для входа удалён." });
    } catch (e) {
      setNote({ ok: false, text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="block-login-phone">
      <Label>Номер WhatsApp для входа</Label>
      {!state ? (
        <p className="text-xs text-muted-foreground">{note?.text ?? "Загрузка…"}</p>
      ) : !state.hasAccount ? (
        <p className="text-xs text-muted-foreground">
          У профиля нет аккаунта. Специалист может войти по своему номеру и нажать «Это я».
        </p>
      ) : (
        <>
          <div className="flex gap-2">
            <Input
              type="tel"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="+7 701 123 45 67"
              disabled={busy || state.source === "claim"}
              data-testid="input-login-phone-admin"
            />
            {state.source !== "claim" && (
              <Button
                type="button"
                variant="secondary"
                disabled={busy || value.trim() === (state.phone ?? "")}
                onClick={() => void save(value.trim() || null)}
                data-testid="button-save-login-phone"
              >
                {busy ? "…" : "Сохранить"}
              </Button>
            )}
          </div>
          {state.source === "claim" && (
            <p className="text-xs text-muted-foreground">Номер подтверждён самим специалистом через заявку.</p>
          )}
          {state.ambiguous && (
            <p className="text-xs text-destructive">К профилю привязано несколько аккаунтов — нужна ручная проверка.</p>
          )}
          {note && <p className={`text-xs ${note.ok ? "text-muted-foreground" : "text-destructive"}`}>{note.text}</p>}
        </>
      )}
    </div>
  );
}
