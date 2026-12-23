# Handsoff

## Deployment assumptions: trusted proxies and rate limiting

Rate-limit identity is derived from the client IP address. Forwarding headers
(`x-forwarded-for`, `x-real-ip`) are only trusted when the request arrives from
a configured trusted proxy hop or a platform-verified source. On untrusted
deployments these headers are ignored, so spoofed values cannot be used to
create fresh rate-limit buckets.

If you deploy behind a reverse proxy or load balancer, configure the trusted
proxy hops (or the platform's verified client-IP source) so that legitimate
proxied client IPs are still rate-limited correctly. Do not expose the app
directly to the internet while relying on forwarding headers for identity.
