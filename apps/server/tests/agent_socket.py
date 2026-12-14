"""Small loopback-only WebSocket client for the Volo process smoke tests."""

import base64
import hashlib
import http.client
import json
import os
import struct


PATH = "/api/v1/agent/stream"
METRICS_PATH = "/api/v1/agent/metrics"


class AgentSocket:
    def __init__(self, case, token=None, *, status=101, path=PATH, **headers):
        connection = http.client.HTTPConnection(*case.address, timeout=5)
        case.addCleanup(connection.close)
        nonce = base64.b64encode(os.urandom(16)).decode("ascii")
        if token is not None:
            headers["X-Agent-Token"] = token
        connection.request("GET", path, headers={
            "Upgrade": "websocket", "Connection": "Upgrade",
            "Sec-WebSocket-Key": nonce, "Sec-WebSocket-Version": "13",
            **headers,
        })
        response = connection.getresponse()
        case.addCleanup(response.close)
        case.assertEqual(response.status, status)
        case.assertTrue(response.getheader("X-Request-Id"))
        if status != 101:
            return
        accept = hashlib.sha1((nonce + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode())
        case.assertEqual(response.getheader("Sec-WebSocket-Accept"),
                         base64.b64encode(accept.digest()).decode())
        self.stream = response.fp
        self.socket = connection.sock

    def send(self, kind, **fields):
        data = json.dumps(dict(kind=kind, **fields)).encode()
        mask = os.urandom(4)
        size = len(data)
        header = bytes([0x81, 128 + size]) if size < 126 else struct.pack("!BBH", 0x81, 254, size)
        self.socket.sendall(header + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def receive(self):
        opcode, size = self.stream.read(2)
        if size == 126:
            size = int.from_bytes(self.stream.read(2), "big")
        if size > 16384:
            raise ValueError("oversized response")
        data = self.stream.read(size)
        if opcode == 0x88:
            return int.from_bytes(data[:2], "big")
        if opcode != 0x81:
            raise ValueError("expected a text frame")
        return json.loads(data)


def replay():
    import subprocess
    import sys
    from pathlib import Path

    from replay_env import process_environment

    build = subprocess.check_output(
        ["cargo", "build", "--locked", "-p", "wearbase-server", "--message-format=json-render-diagnostics"],
        text=True,
    )
    [server] = [item["executable"] for item in map(json.loads, build.splitlines())
                if item.get("executable") and item["target"]["name"] == "wearbase-server"]
    subprocess.run([sys.executable, "-B", Path(__file__).with_name("smoke.py"), server, "-k", "test_agent"],
                   check=True, env=process_environment())


if __name__ == "__main__":
    replay()
