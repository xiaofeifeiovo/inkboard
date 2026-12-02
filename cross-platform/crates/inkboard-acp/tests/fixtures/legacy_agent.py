"""Exercise ACP branches absent from the original Swift MockAgent."""
import json
import os
import sys

mode = sys.argv[1]
authenticated = False
model = "default"
cancel_seen = False
serial = 0
pending = {}

def send(**fields):
    print(json.dumps(dict(jsonrpc="2.0", **fields)), flush=True)

for line in sys.stdin:
    msg = json.loads(line)
    assert msg["jsonrpc"] == "2.0"
    method, mid, p = msg.get("method"), msg.get("id"), msg.get("params", {})
    if method == "initialize":
        assert p == {"protocolVersion": 1, "clientInfo": {"name": "Inkboard", "version": "1.0"},
                     "clientCapabilities": {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}}
        send(id=mid, result={"protocolVersion": 1, "authMethods": [] if mode == "noauth" else [{"id": "first"}, {"id": "other"}]})
    elif method == "authenticate":
        assert p == {"methodId": "first"} and not authenticated
        authenticated = True
        send(id=mid, result={})
    elif method == "session/new":
        assert os.path.samefile(p["cwd"], os.getcwd()) and p["mcpServers"] == []
        if not authenticated or mode == "denied":
            send(id=mid, error={"code": -32000, "message": "login"})
            continue
        serial += 1
        send(id=mid, result={"sessionId": str(serial), "models": {"currentModelId": "default",
             "availableModels": [{"modelId": "default"}, {"modelId": "legacy", "name": "Legacy"}]}})
    elif method == "session/set_model":
        model = p["modelId"]
        send(id=mid, result={})
    elif method == "session/prompt":
        sid, text = p["sessionId"], p["prompt"][0]["text"]
        if text in ("refusal", "empty"):
            send(id=mid, result={"stopReason": "refusal" if text == "refusal" else "end_turn"})
            continue
        if text == "CHECK":
            assert cancel_seen
        pending[sid] = mid
        if text == "SLOW":
            continue
        send(id="tool-"+sid, method="fs/read_text_file", params={"sessionId": sid})
    elif method == "session/cancel":
        cancel_seen = True
        send(id=pending.pop(p["sessionId"]), result={"stopReason": "cancelled"})
    elif method is None:
        kind, sid = mid.split("-")
        if kind == "tool":
            assert msg["error"]["code"] == -32601
            send(id="reject-"+sid, method="session/request_permission", params={"options":[
                {"optionId":"yes","kind":"allow_always"},{"optionId":"never","kind":"reject_always"}]})
        elif kind == "reject":
            assert msg["result"]["outcome"] == {"outcome":"selected","optionId":"never"}
            send(id="cancel-"+sid, method="session/request_permission", params={"options":[]})
        else:
            assert msg["result"]["outcome"] == {"outcome":"cancelled"}
            send(method="session/update", params={"sessionId":sid,"update":{"sessionUpdate":"agent_message_chunk",
                 "content":{"type":"text","text":model}}})
            send(id=pending.pop(sid), result={"stopReason":"end_turn"})
    else:
        raise AssertionError(method)
