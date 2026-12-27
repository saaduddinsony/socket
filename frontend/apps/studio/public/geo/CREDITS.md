# Country of an address

`ipv4-country.bin` is built from the **IP to Country Lite** database by
[DB-IP](https://db-ip.com), edition December 2026, used under the
[Creative Commons Attribution 4.0 International License](https://creativecommons.org/licenses/by/4.0/).

IP Geolocation by DB-IP: https://db-ip.com

What was changed: only the IPv4 ranges were kept, and they were packed into a small
binary file (the first address of each range and a two-letter country code). Socket
reads it on the server to say roughly where the server is when the hosting company
does not report a region. The address is never sent anywhere.

Layout of the file: `SKIP4C01`, the number of ranges and the number of country codes
(both 32-bit, little endian), the first address of every range (32-bit, little endian,
ascending), one byte per range with the index of its country code, then the codes
(two ASCII letters each; `ZZ` means not assigned to a country).
