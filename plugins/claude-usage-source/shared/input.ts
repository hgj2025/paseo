import { z } from "zod";

export const routeSchema = z
  .object({
    store: z.literal("astergate"),
    gatewayKey: z.string().min(1),
    rowKey: z.string().min(1),
  })
  .strict();

export const inputSchema = z
  .object({
    route: routeSchema,
  })
  .strict();

export type UsageInput = z.infer<typeof inputSchema>;
