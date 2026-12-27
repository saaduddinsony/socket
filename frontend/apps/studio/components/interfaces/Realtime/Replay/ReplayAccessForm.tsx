import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import {
  Button,
  Card,
  CardContent,
  CardFooter,
  Form_Shadcn_,
  FormControl_Shadcn_,
  FormField_Shadcn_,
  Input_Shadcn_,
  Select_Shadcn_,
  SelectContent_Shadcn_,
  SelectItem_Shadcn_,
  SelectTrigger_Shadcn_,
  SelectValue_Shadcn_,
  Switch,
} from "ui";
import { Admonition } from "ui-patterns/admonition";
import { FormItemLayout } from "ui-patterns/form/FormItemLayout/FormItemLayout";
import * as z from "zod";

import {
  DEFAULT_REPLAY_ACCESS,
  prefixProblem,
  type ReplayAccess,
} from "./Replay.utils";
import { useReplayAccessMutation } from "@/data/realtime/replay-access-mutation";

const FormSchema = z
  .object({
    readers: z.enum(["users", "everyone"]),
    kind: z.enum(["prefix", "own", "all"]),
    prefix: z.string(),
    clientsStore: z.boolean(),
  })
  .superRefine(({ kind, prefix }, context) => {
    const problem = kind === "all" ? undefined : prefixProblem(prefix);
    if (problem)
      context.addIssue({ code: "custom", path: ["prefix"], message: problem });
  });

type FormValues = z.infer<typeof FormSchema>;

const toForm = ({
  readers,
  clientsStore,
  scope,
}: ReplayAccess): FormValues => ({
  readers,
  clientsStore,
  kind: scope.kind,
  prefix: scope.kind === "all" ? "" : scope.prefix,
});

export const fromForm = ({
  readers,
  kind,
  prefix,
  clientsStore,
}: FormValues): ReplayAccess => ({
  readers: kind === "own" ? "users" : readers,
  clientsStore,
  scope: kind === "all" ? { kind } : { kind, prefix },
});

interface ReplayAccessFormProps {
  projectRef: string;
  connectionString?: string | null;
  /** What is saved, or undefined when nothing on this page has been saved */
  access?: ReplayAccess;
  isSetUp: boolean;
  canEdit: boolean;
}

export const ReplayAccessForm = ({
  projectRef,
  connectionString,
  access,
  isSetUp,
  canEdit,
}: ReplayAccessFormProps) => {
  const form = useForm<FormValues>({
    resolver: zodResolver(FormSchema),
    values: toForm(access ?? DEFAULT_REPLAY_ACCESS),
    // The query reads the policies again now and then. What is being typed stays.
    resetOptions: { keepDirtyValues: true },
  });
  const { mutate: save, isPending } = useReplayAccessMutation({
    onSuccess: (_, { change }) => {
      if (change.type === "save") form.reset(toForm(change.access));
      toast.success(isSetUp ? "Access saved" : "Replay is on");
    },
  });

  const kind = form.watch("kind");
  const readers = form.watch("readers");
  const { isDirty } = form.formState;
  const forEveryone = readers === "everyone" && kind !== "own";

  const onSubmit = (values: FormValues) =>
    save({
      projectRef,
      connectionString,
      change: { type: "save", access: fromForm(values) },
    });

  return (
    <Form_Shadcn_ {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)}>
        <Card>
          <CardContent>
            <FormField_Shadcn_
              control={form.control}
              name="kind"
              render={({ field }) => (
                <FormItemLayout
                  layout="flex-row-reverse"
                  label="Channels"
                  description="Which private channels this access is for."
                >
                  <Select_Shadcn_
                    value={field.value}
                    onValueChange={field.onChange}
                    disabled={!canEdit}
                  >
                    <FormControl_Shadcn_>
                      <SelectTrigger_Shadcn_
                        className="w-full md:w-72"
                        aria-label="Channels"
                      >
                        <SelectValue_Shadcn_ />
                      </SelectTrigger_Shadcn_>
                    </FormControl_Shadcn_>
                    <SelectContent_Shadcn_>
                      <SelectItem_Shadcn_ value="prefix">
                        Names that start the same way
                      </SelectItem_Shadcn_>
                      <SelectItem_Shadcn_ value="own">
                        A channel of each user&apos;s own
                      </SelectItem_Shadcn_>
                      <SelectItem_Shadcn_ value="all">
                        Every private channel
                      </SelectItem_Shadcn_>
                    </SelectContent_Shadcn_>
                  </Select_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>

          {kind !== "all" && (
            <CardContent>
              <FormField_Shadcn_
                control={form.control}
                name="prefix"
                render={({ field }) => (
                  <FormItemLayout
                    layout="flex-row-reverse"
                    label="Start of the name"
                    description={
                      kind === "own"
                        ? `The user's ID follows it, so each user only reaches ${field.value || "user:"}<their ID>.`
                        : `Covers names such as ${field.value || "room:"}1.`
                    }
                  >
                    <FormControl_Shadcn_>
                      <Input_Shadcn_
                        {...field}
                        className="w-full md:w-72"
                        placeholder={kind === "own" ? "user:" : "room:"}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={!canEdit}
                      />
                    </FormControl_Shadcn_>
                  </FormItemLayout>
                )}
              />
            </CardContent>
          )}

          {kind !== "own" && (
            <CardContent>
              <FormField_Shadcn_
                control={form.control}
                name="readers"
                render={({ field }) => (
                  <FormItemLayout
                    layout="flex-row-reverse"
                    label="Who can join and replay"
                    description="They get new messages on these channels, and the ones they missed."
                  >
                    <Select_Shadcn_
                      value={field.value}
                      onValueChange={field.onChange}
                      disabled={!canEdit}
                    >
                      <FormControl_Shadcn_>
                        <SelectTrigger_Shadcn_
                          className="w-full md:w-72"
                          aria-label="Who can join and replay"
                        >
                          <SelectValue_Shadcn_ />
                        </SelectTrigger_Shadcn_>
                      </FormControl_Shadcn_>
                      <SelectContent_Shadcn_>
                        <SelectItem_Shadcn_ value="users">
                          Signed-in users
                        </SelectItem_Shadcn_>
                        <SelectItem_Shadcn_ value="everyone">
                          Everyone with the public key
                        </SelectItem_Shadcn_>
                      </SelectContent_Shadcn_>
                    </Select_Shadcn_>
                  </FormItemLayout>
                )}
              />
            </CardContent>
          )}

          <CardContent>
            <FormField_Shadcn_
              control={form.control}
              name="clientsStore"
              render={({ field }) => (
                <FormItemLayout
                  layout="flex-row-reverse"
                  label="They can also send and store messages"
                  description="When this is off, only your own server and your database can send messages here."
                >
                  <FormControl_Shadcn_>
                    <Switch
                      checked={field.value}
                      onCheckedChange={field.onChange}
                      disabled={!canEdit}
                      aria-label="They can also send and store messages"
                    />
                  </FormControl_Shadcn_>
                </FormItemLayout>
              )}
            />
          </CardContent>

          {forEveryone && (
            <CardContent>
              <Admonition
                type="warning"
                title="Anyone who has your app can read these messages"
                description="The public key is in every copy of your app. Choose signed-in users for anything private."
              />
            </CardContent>
          )}
          {!forEveryone && kind === "all" && (
            <CardContent>
              <Admonition
                type="warning"
                title="Every signed-in user can read every private channel"
                description="They only need to know a channel's name. Limit it to names that start the same way if some channels are not for everyone."
              />
            </CardContent>
          )}

          <CardFooter className="justify-end gap-2">
            {isDirty && (
              <Button
                type="default"
                disabled={isPending}
                onClick={() => form.reset()}
              >
                Cancel
              </Button>
            )}
            <Button
              type="primary"
              htmlType="submit"
              loading={isPending}
              disabled={!canEdit || (isSetUp && !!access && !isDirty)}
            >
              {isSetUp ? "Save" : "Turn on Replay"}
            </Button>
          </CardFooter>
        </Card>
      </form>
    </Form_Shadcn_>
  );
};
