"""Observe the real worker's pre-formatting text in the qualification subprocess."""
import inference_worker as worker


def main():
    transcribe = worker.transcribe
    postprocess = worker.postprocess_results
    raw = []

    def observe_postprocess(text, *args, **kwargs):
        raw.append(text)
        return postprocess(text, *args, **kwargs)

    def observe_transcribe(*args, **kwargs):
        raw.clear()
        response = transcribe(*args, **kwargs)
        if "error" not in response:
            response["raw_text"] = raw[0] if raw else ""
        return response

    worker.postprocess_results = observe_postprocess
    worker.transcribe = observe_transcribe
    worker.main()


if __name__ == "__main__":
    main()
