import { ChevronLeft } from "lucide-react";
import Link from "next/link";
import { PropsWithChildren, ReactNode, useEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogSectionSeparator,
  DialogTitle,
  Input_Shadcn_,
  Label_Shadcn_,
} from "ui";
import { Admonition } from "ui-patterns/admonition";

/** Mirrors the rule the server applies to bucket, index and namespace names. */
export const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const NAME_RULE =
  "1 to 63 letters, digits, dots, dashes and underscores";

/** Storage counts creation times of vector buckets and indexes in seconds. */
export const formatSeconds = (seconds?: number) =>
  seconds ? new Date(seconds * 1000).toLocaleString() : "";

export const BackLink = ({
  href,
  children,
}: PropsWithChildren<{ href: string }>) => (
  <Link
    href={href}
    className="inline-flex items-center gap-1 text-sm text-foreground-light hover:text-foreground transition-colors"
  >
    <ChevronLeft size={14} />
    {children}
  </Link>
);

/** A dialog that asks for one name. */
export const NameDialog = ({
  visible,
  title,
  label,
  placeholder,
  description,
  confirmLabel,
  loading,
  error,
  onCancel,
  onConfirm,
}: {
  visible: boolean;
  title: string;
  label: string;
  placeholder: string;
  description?: ReactNode;
  confirmLabel: string;
  loading: boolean;
  error?: string;
  onCancel: () => void;
  onConfirm: (name: string) => void;
}) => {
  const [name, setName] = useState("");
  useEffect(() => {
    if (visible) setName("");
  }, [visible]);
  const valid = NAME_PATTERN.test(name);

  return (
    <Dialog open={visible} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent size="small" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogSectionSeparator />
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !loading) onConfirm(name);
          }}
        >
          <DialogSection className="flex flex-col gap-y-3">
            <div className="flex flex-col gap-y-2">
              <Label_Shadcn_ htmlFor="socket-bucket-name">
                {label}
              </Label_Shadcn_>
              <Input_Shadcn_
                id="socket-bucket-name"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder={placeholder}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <p className="text-xs text-foreground-lighter">
                {name.length > 0 && !valid
                  ? `Use ${NAME_RULE}.`
                  : "It cannot be changed later."}
              </p>
            </div>
            {description && (
              <div className="text-sm text-foreground-light">{description}</div>
            )}
            {error && <Admonition type="destructive" title={error} />}
          </DialogSection>
          <DialogFooter>
            <Button
              type="default"
              htmlType="button"
              disabled={loading}
              onClick={onCancel}
            >
              Cancel
            </Button>
            <Button
              type="primary"
              htmlType="submit"
              loading={loading}
              disabled={!valid}
            >
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
};
