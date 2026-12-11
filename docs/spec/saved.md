# Spec: Saved Messages

Index and Terms: [docs/spec.md](../spec.md).
Related: [effective access](accounts.md#members-roles-and-invites), [DM grant lifetimes](dms.md), [Message changes](realtime.md#message-changes-160-partly-implemented).

## Saved Messages (#1578)

- Every active Role, including Guest, can save a readable Message. Saved Messages belong to one Member in one Organization, with no Owner/Admin override. Saving confers no access. Archived Channels remain readable and savable.
- List and ids reads use one read-only REPEATABLE READ snapshot of current Membership, Search visibility, and the caller's rows. Loss of access hides a row and regain reveals it. Edit shows current content. Move preserves the Message and creation position and shows its current Topic. Delete hides the item and refuses new saves.
- Both reads count the caller's unavailable (inaccessible or deleted) rows across the entire set. Only the count is disclosed. The list pages newest save first, breaking ties by descending Message id. Its authenticated cursor is scoped to the Member and Organization. Each page reapplies access.
- Save and unsave set desired state. A repeated save preserves its time. Saving again after unsaving moves the item to the top. Single unsave is uniform without Channel access and requires the path Channel to match the saved row.
- A Member may keep 1,000 rows per Organization, including inaccessible items. Save serializes per owner and prunes deleted rows before checking the cap. Bulk unsave shares that lock. It removes only the caller's unavailable rows in its fresh snapshot and returns only the removed count. If regain is visible in that snapshot, the row stays.
- All routes require an Account Session, reject unknown query parameters and return `Cache-Control: no-store`. Validate mutation input before an Organization denial and list/ids input after it. Save checks Organization, Channel access, Message in Channel, deletion, existing save and cap in that order. Use [K10](channels.md#channel-rename-and-archive-410-implemented) for owner-lock timeouts.
- Changes publish no real-time notices.

### Client behaviour (proposed)

- Clients refetch after their own writes (including unknown outcomes), on ready/reset, Channel access or list change, Organization switch and opening Saved Messages. While open, observed access loss or Delete removes affected items immediately. Open a Message in context using its id and creation position.
