# wykop-index

Daily sentiment tries Gemini 4 Hydrogen, then 3.8 Flash and 3.6 Flash.
Tomek video analysis skips Hydrogen or 3.8 Flash if that model returned a
503 during sentiment. It adds 3.6 Flash when either model was skipped.
[Provider configuration and tests](../AI_PROVIDERS.md)
