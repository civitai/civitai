export type IdentityFields = { username: string; email: string; name: string };

/** Leaves only the edited fields in the post: the action and the endpoint treat an absent field as "keep". */
export function dropUnchangedFields(formData: FormData, before: IdentityFields): void {
  for (const [field, value] of Object.entries(before))
    if (formData.get(field) === value) formData.delete(field);
}
