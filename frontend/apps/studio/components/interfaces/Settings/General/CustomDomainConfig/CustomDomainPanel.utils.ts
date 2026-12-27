/**
 * How nginx sends a domain to the API of one project, and to nothing else of the server.
 * @param path what stands in front of the project's addresses, '' for the default project
 */
export function forwardingExample(hostname: string, path: string): string {
  const headers = [
    'proxy_http_version 1.1;',
    'proxy_set_header Host $host;',
    'proxy_set_header Upgrade $http_upgrade;',
    'proxy_set_header Connection $http_connection;',
    'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    'proxy_buffering off;',
    // Where to continue an upload: Socket does not know that people came over HTTPS
    `proxy_redirect ~^https?://${hostname.replaceAll('.', '\\.')}(:\\d+)?/(.*)$ https://${hostname}/$2;`,
  ].map((line) => `  ${line}`)
  const apis = `auth|rest|graphql|storage|realtime${path ? '' : '|functions'}`
  return [
    'server {',
    '  listen 443 ssl;',
    `  server_name ${hostname};`,
    '  # ssl_certificate and ssl_certificate_key for this name',
    '',
    '  client_max_body_size 0;',
    ...headers,
    '',
    `  location ~ ^/(${apis})/v1(/|$) {`,
    `    proxy_pass http://127.0.0.1:8000${path}$request_uri;`,
    '  }',
    ...(path
      ? [
          '',
          '  # Some answers hold the full address of the project',
          `  location ~ ^${path}/(${apis})/v1(/|$) {`,
          '    proxy_pass http://127.0.0.1:8000$request_uri;',
          '  }',
        ]
      : []),
    '}',
  ].join('\n')
}
