# Bookmark and favorite privacy issue

**Recorded:** 2026-12-09  
**Status:** Deferred at the user's request. No further implementation, migration, or publication is authorized by this memo.

## Expected behavior and reported issue

Bookmark and favorite lists are intended to be accessible only to their owner. A direct TweetWeb profile link such as `/author/<userId>?view=bookmarks` can open another user's bookmarks in the original implementation. The `favorites` view has the same gap.

The profile header hides the personal tabs on other users' profiles, but the original `UserPage.vue` accepts the query parameter without checking ownership. Hiding navigation does not authorize access.

## Backend and storage exposure

Three separate paths need attention for complete privacy:

- The original `get_user_meta` endpoint serves `bookmark_list` and `favorite_list` for the supplied `userid` without verifying the caller owns that account.
- Per-tweet saved-state reads accept a claimed `appuserid`. `viewerSavedFlags` reads the named user's lists, and `get_tweet` can fall back to tweet-side membership. This can reveal individual bookmark or favorite membership without opening the full list.
- User and Tweet MiMeis contain saved membership in publicly replicated storage. File records use membership directories such as `bookmarks` and `favorites`; Database records use the corresponding hash keys. An application API check alone does not make those stored records private.

Previously distributed snapshots and client caches cannot be recalled by changing the API or the current storage version.

## Work disposition

The unfinished privacy changes in TweetWeb, TweetBackendApp, Tweet-iOS, and Tweet were reverted at the user's request on 2026-12-09. Only this issue memo is retained. Nothing was deployed or migrated. Saved lists still use the existing public storage, and the list and per-tweet access issues remain unresolved.

## Considerations for future work

A complete change would need private storage for membership, authenticated per-tweet saved-state reads, and coordinated Web, iOS, and Android updates. Owner sessions are valid only on the node that issued them, so private reads need the account's root node or an explicitly authenticated delegation design. A supplied `userid` or `appuserid` is not proof of ownership.

Moving saved data out of published profiles also requires an explicit transfer path for account moves. Recovery from a lost root cannot depend on public profile replicas containing private lists. Migration must preserve saved entries and their ordering, handle interrupted commits, and distinguish local migration from cleanup of existing public tweet-side membership.

Older clients do not authenticate all saved-list and saved-state reads. Strict privacy would require updated clients; compatibility and migration policy must be settled when this work resumes. No compatibility exception or migration is being applied now.

Relevant implementation files are `src/components/UserPage.vue`, `src/views/AppHeader.vue`, and `src/stores/tweetStore.ts` in TweetWeb; `profile_entries.go`, `engagement_entries.go`, `tweet_entries.go`, `user_entries.go`, and `file_store.go` in TweetBackendApp; and the native clients' `HproseInstance` implementations. Future changes must preserve the canonical [data and synchronization contract](../../Leither/cfa532-docs/integrations/tweet/DATA_AND_SYNC_CONTRACT.md).
