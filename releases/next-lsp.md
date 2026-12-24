# v0.174.0

**Language servers start again.** Since v0.147.0 no language server could be
started: pressing `Start` in the `Language Servers` panel answered
`readUserSettings is not defined`, for every language. The list of servers
failed for the same reason, so the menu showed only the five entries it uses
while it waits for that list.

Starting works again, and the menu shows all 19 servers. Your settings were not
touched.

A release now stops when a server file uses a name that nothing defines, which
is the mistake behind this one.

Update and restart the server to get the fix.
