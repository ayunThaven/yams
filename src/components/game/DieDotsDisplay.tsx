const pipsByFace: Record<number, number[]> = {
  1: [4],
  2: [0, 8],
  3: [0, 4, 8],
  4: [0, 2, 6, 8],
  5: [0, 2, 4, 6, 8],
  6: [0, 2, 3, 5, 6, 8],
}

const rowAlignment = ['items-start', 'items-center', 'items-end']
const columnAlignment = ['justify-start', 'justify-center', 'justify-end']

export default function DieDotsDisplay({ value }: { value: number }) {
  const pips = pipsByFace[value]

  return (
    <div className="flex h-full w-full items-center justify-center">
      {pips ? (
        <div className="grid h-full w-full grid-cols-3 grid-rows-3 gap-1 p-2">
          {Array.from({ length: 9 }, (_, index) => (
            <div key={index} className={pips.includes(index)
              ? `flex ${rowAlignment[Math.floor(index / 3)]} ${columnAlignment[index % 3]}`
              : undefined}
            >
              {pips.includes(index) && <div className="die-dot" />}
            </div>
          ))}
        </div>
      ) : <span>{value}</span>}
    </div>
  )
}
