import { z } from "zod";

export const inputSchema = z.discriminatedUnion("store", [
  z
    .object({
      store: z.enum(["env", "file"]),
      locator: z.string().min(1),
      origin: z.string().url().optional(),
    })
    .strict(),
  z
    .object({
      store: z.literal("gateway"),
      key: z.string().min(1),
      origin: z.string().url(),
    })
    .strict(),
]);

export type UsageInput = z.infer<typeof inputSchema>;
