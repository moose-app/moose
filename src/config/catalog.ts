import { z } from "zod";

/** The service catalog (docs/design/022-service-catalog.md). Its content is a file of its own, never part of this config. */
export const catalogSchema = z
  .strictObject({
    // A YAML file, or a directory whose *.yaml / *.yml files are read together. Unset: no catalog, and no service-owner skill.
    path: z.string().min(1).optional(),
    // How often the files are checked for a change (a ConfigMap mount changes in place).
    reloadSec: z.number().int().min(1).max(3600).default(30),
  })
  .prefault({});
