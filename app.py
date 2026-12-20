# http://127.0.0.1:11434/v1/chat/completions
# pip install flask requests

from flask import request, Flask, jsonify, render_template
import requests
import json

app = Flask(__name__)

OLLAMA_URL = "http://127.0.0.1:11434/api/chat"
MODEL_NAME = "qwen2.5:3b"
HISTORY_FILE = "history.json"

@app.route("/")
@app.route("/index")
def main():
    return render_template('main.html')


@app.route("/chat", methods=["POST"])
def chat():
	data = request.get_json()

	if not data or "text" not in data:
		return jsonify({
				"error": "Поле text обязательно"
			}), 400

	user_text = data["text"]
	write_message("user", user_text)
	payload = {
		"model": MODEL_NAME,
		"messages": read_history(),
		"stream": False,
		"keep_alive": "10m",
		"options": {
			"temperature": 0.7,
			"num_ctx": 16384,
			"num_thread": 4
		}
	}

	print("Модель думает..", flush=True)
	response = requests.post(OLLAMA_URL, json=payload, timeout=600)

	result = response.json()

	#print(result["message"]["content"], flush=True)
	write_message("assistant", result["message"]["content"])
	return jsonify({
			"response": result["message"]["content"]
		})

def read_history():
    try:
        with open(HISTORY_FILE, "r", encoding="utf-8") as file:
            return json.load(file)
    except Exception:
        return []


def write_message(role, content):
    history = read_history()
    history.append({"role": role, "content": content})
    with open(HISTORY_FILE, "w", encoding="utf-8") as file:
        json.dump(history, file, ensure_ascii=False, indent=4)

if __name__ == "__main__":
	app.run(
		host="0.0.0.0",
		port=8000,
		debug=True
	)