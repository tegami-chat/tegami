// Tegami relays. In development: the relay in app/relay started with `npm run dev`.
// Kept in its own file so that what only needs the address (relay-http) does not load the app's state.
export const RELAYS = (process.env.EXPO_PUBLIC_TEGAMI_RELAYS ?? 'wss://relay.tegami.chat').split(',');
