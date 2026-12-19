// A one-turn, private LocalAGI adapter. The parent validates the output and
// owns the deadline. Never install connectors or persistent memory here.
package main

import (
	"context"
	"encoding/json"
	"github.com/mudler/LocalAGI/core/agent"
	"github.com/mudler/LocalAGI/core/types"
	"io"
	"os"
	"time"
)

type turn struct{ Model, URL, Key, Instructions, Input string }

func main() {
	var t turn
	if json.NewDecoder(io.LimitReader(os.Stdin, 65536)).Decode(&t) != nil || t.Input == "" {
		os.Exit(2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 18*time.Second)
	defer cancel()
	a, err := agent.New(agent.WithContext(ctx), agent.WithCharacter(agent.Character{Name: "Noona"}),
		agent.WithLLMAPIURL(t.URL), agent.WithLLMAPIKey(t.Key), agent.WithModel(t.Model),
		// Only Sage dispatches actions. A synthetic sink tool can leave the
		// original user turn as the last message on a single iteration.
		agent.WithSystemPrompt(t.Instructions), agent.DisableSinkState, agent.WithMaxEvaluationLoops(1), agent.WithTimeout("17s"))
	if err != nil {
		os.Exit(3)
	}
	result := a.AskDirect(types.WithContext(ctx), types.WithText(t.Input))
	if result == nil || result.Error != nil {
		os.Exit(4)
	}
	json.NewEncoder(os.Stdout).Encode(map[string]any{"answer": result.Response})
}
