/** Shared Zod schemas for the project (single source of truth). */
import { z } from "zod";

export const exampleItemSchema = z.object({
	id: z.string(),
	subject: z.string(),
	body: z.string(),
	customerTier: z.enum(["enterprise", "growth", "starter"]),
});
export type ExampleItem = z.infer<typeof exampleItemSchema>;
