#!/usr/bin/env python3
"""Local Qwen Image Edit bridge used by Asset Forge for identity-preserving poses."""

import argparse
from pathlib import Path

import torch
from PIL import Image
from diffusers import QwenImageEditPipeline


def parse_arguments():
    parser = argparse.ArgumentParser(description="Generate one Qwen Image Edit PNG.")
    parser.add_argument("--input", required=True, help="Reference PNG path")
    parser.add_argument("--output", required=True, help="Output PNG path")
    parser.add_argument("--prompt", required=True, help="Image-edit instruction")
    parser.add_argument("--seed", type=int, default=742, help="Deterministic generation seed")
    return parser.parse_args()


def main():
    args = parse_arguments()
    input_path = Path(args.input)
    output_path = Path(args.output)
    if not input_path.is_file():
        raise FileNotFoundError(f"Qwen reference PNG is missing: {input_path}")
    if not torch.backends.mps.is_available():
        raise RuntimeError("Qwen Image Edit requires Apple Metal (MPS) on this Mac.")

    source = Image.open(input_path).convert("RGBA")
    # Qwen accepts RGB. Preserve a known background that Asset Forge can key
    # back to transparency after the edit completes.
    canvas = Image.new("RGBA", source.size, (255, 0, 255, 255))
    canvas.alpha_composite(source)

    print("Loading Qwen Image Edit on Apple Metal…", flush=True)
    pipeline = QwenImageEditPipeline.from_pretrained(
        "Qwen/Qwen-Image-Edit",
        torch_dtype=torch.bfloat16,
        local_files_only=True,
    )
    pipeline.to("mps")
    print("Generating Qwen pose…", flush=True)
    image = pipeline(
        image=canvas.convert("RGB"),
        prompt=args.prompt,
        true_cfg_scale=4.0,
        num_inference_steps=20,
        height=1024,
        width=1024,
        generator=torch.Generator(device="cpu").manual_seed(args.seed),
    ).images[0]
    output_path.parent.mkdir(parents=True, exist_ok=True)
    image.save(output_path)
    print("Qwen pose saved.", flush=True)


if __name__ == "__main__":
    main()
